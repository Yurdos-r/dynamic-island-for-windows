//! Microphone source for the `privacy` topic: WASAPI capture sessions.
//!
//! Every active capture endpoint (`IMMDeviceEnumerator`, `eCapture`) has an
//! `IAudioSessionManager2`; a session in `AudioSessionStateActive` belongs to
//! a process that is capturing right now. Nothing is polled: the tracker
//! registers for
//! - endpoint add/remove/state changes (`IMMNotificationClient`),
//! - new sessions on each endpoint (`IAudioSessionNotification`),
//! - state changes of each session (`IAudioSessionEvents`),
//!
//! and every callback only raises a flag on the shared [`Signal`]. The privacy
//! thread then calls [`MicTracker::refresh_devices`] / [`MicTracker::scan`],
//! so no COM call is ever made from inside a callback (unregistering from a
//! callback deadlocks).
//!
//! Session notifications are only delivered to an MTA thread, and only after
//! `GetSessionEnumerator` has been called once per manager; `scan` does both.

use std::sync::Arc;

use windows::core::{implement, Interface, BOOL, GUID, PCWSTR, PWSTR};
use windows::Win32::Foundation::{PROPERTYKEY, S_OK};
use windows::Win32::Media::Audio::{
    eCapture, AudioSessionDisconnectReason, AudioSessionState, AudioSessionStateActive, DisconnectReasonServerShutdown,
    DisconnectReasonSessionDisconnected, DisconnectReasonSessionLogoff, EDataFlow, ERole, IAudioSessionControl,
    IAudioSessionControl2, IAudioSessionEvents, IAudioSessionEvents_Impl, IAudioSessionManager2,
    IAudioSessionNotification, IAudioSessionNotification_Impl, IMMDevice, IMMDeviceEnumerator, IMMNotificationClient,
    IMMNotificationClient_Impl, MMDeviceEnumerator, DEVICE_STATE, DEVICE_STATE_ACTIVE,
};
use windows::Win32::System::Com::{CoCreateInstance, CoTaskMemFree, CLSCTX_ALL};

use crate::privacy::Signal;

/// Takes ownership of a CoTaskMem string returned by COM.
fn take_co_string(p: PWSTR) -> String {
    if p.is_null() {
        return String::new();
    }
    let s = unsafe { p.to_string() }.unwrap_or_default();
    unsafe { CoTaskMemFree(Some(p.0 as *const _)) };
    s
}

#[implement(IMMNotificationClient)]
struct DeviceEvents {
    signal: Arc<Signal>,
}

impl IMMNotificationClient_Impl for DeviceEvents_Impl {
    fn OnDeviceStateChanged(&self, _id: &PCWSTR, _state: DEVICE_STATE) -> windows::core::Result<()> {
        self.signal.raise(Signal::DEVICES);
        Ok(())
    }
    fn OnDeviceAdded(&self, _id: &PCWSTR) -> windows::core::Result<()> {
        self.signal.raise(Signal::DEVICES);
        Ok(())
    }
    fn OnDeviceRemoved(&self, _id: &PCWSTR) -> windows::core::Result<()> {
        self.signal.raise(Signal::DEVICES);
        Ok(())
    }
    fn OnDefaultDeviceChanged(&self, _flow: EDataFlow, _role: ERole, _id: &PCWSTR) -> windows::core::Result<()> {
        Ok(())
    }
    fn OnPropertyValueChanged(&self, _id: &PCWSTR, _key: &PROPERTYKEY) -> windows::core::Result<()> {
        Ok(())
    }
}

#[implement(IAudioSessionNotification)]
struct SessionCreated {
    signal: Arc<Signal>,
}

impl IAudioSessionNotification_Impl for SessionCreated_Impl {
    fn OnSessionCreated(&self, _session: windows::core::Ref<'_, IAudioSessionControl>) -> windows::core::Result<()> {
        self.signal.raise(Signal::MIC);
        Ok(())
    }
}

#[implement(IAudioSessionEvents)]
struct SessionEvents {
    signal: Arc<Signal>,
}

impl IAudioSessionEvents_Impl for SessionEvents_Impl {
    fn OnDisplayNameChanged(&self, _name: &PCWSTR, _ctx: *const GUID) -> windows::core::Result<()> {
        Ok(())
    }
    fn OnIconPathChanged(&self, _path: &PCWSTR, _ctx: *const GUID) -> windows::core::Result<()> {
        Ok(())
    }
    fn OnSimpleVolumeChanged(&self, _volume: f32, _mute: BOOL, _ctx: *const GUID) -> windows::core::Result<()> {
        Ok(())
    }
    fn OnChannelVolumeChanged(
        &self,
        _count: u32,
        _volumes: *const f32,
        _changed: u32,
        _ctx: *const GUID,
    ) -> windows::core::Result<()> {
        Ok(())
    }
    fn OnGroupingParamChanged(&self, _param: *const GUID, _ctx: *const GUID) -> windows::core::Result<()> {
        Ok(())
    }
    fn OnStateChanged(&self, _state: AudioSessionState) -> windows::core::Result<()> {
        self.signal.raise(Signal::MIC);
        Ok(())
    }
    fn OnSessionDisconnected(&self, reason: AudioSessionDisconnectReason) -> windows::core::Result<()> {
        let flags = if reason == DisconnectReasonServerShutdown
            || reason == DisconnectReasonSessionLogoff
            || reason == DisconnectReasonSessionDisconnected
        {
            // The audio service stopped or the (RDP) session went away: every
            // manager we hold is stale, rebuild the tracker.
            Signal::MIC | Signal::RESET
        } else {
            // Device removal, format change, exclusive-mode override.
            Signal::MIC | Signal::DEVICES
        };
        self.signal.raise(flags);
        Ok(())
    }
}

/// One session we listen to, keyed by its instance identifier (the
/// enumerator hands out a new COM object for the same session every time).
struct Session {
    instance: String,
    control: IAudioSessionControl,
    sink: IAudioSessionEvents,
}

impl Drop for Session {
    fn drop(&mut self) {
        unsafe {
            let _ = self.control.UnregisterAudioSessionNotification(&self.sink);
        }
    }
}

struct Endpoint {
    id: String,
    manager: IAudioSessionManager2,
    sink: IAudioSessionNotification,
    sessions: Vec<Session>,
}

impl Endpoint {
    fn open(id: String, device: &IMMDevice, signal: &Arc<Signal>) -> Result<Endpoint, String> {
        let manager: IAudioSessionManager2 = unsafe { device.Activate(CLSCTX_ALL, None) }
            .map_err(|e| format!("IMMDevice::Activate(IAudioSessionManager2) failed: {e}"))?;
        let sink: IAudioSessionNotification = SessionCreated { signal: signal.clone() }.into();
        unsafe { manager.RegisterSessionNotification(&sink) }
            .map_err(|e| format!("RegisterSessionNotification failed: {e}"))?;
        Ok(Endpoint { id, manager, sink, sessions: Vec::new() })
    }

    /// Appends the pid of every active session, registering state-change
    /// events on sessions seen for the first time (before reading their state,
    /// so no transition is lost) and dropping sessions that are gone.
    fn scan(&mut self, signal: &Arc<Signal>, active: &mut Vec<u32>) -> windows::core::Result<()> {
        let list = unsafe { self.manager.GetSessionEnumerator() }?;
        let count = unsafe { list.GetCount() }?;
        let mut seen: Vec<String> = Vec::with_capacity(count.max(0) as usize);

        for index in 0..count {
            let Ok(control) = (unsafe { list.GetSession(index) }) else {
                continue;
            };
            let Ok(control2) = control.cast::<IAudioSessionControl2>() else {
                continue;
            };
            if unsafe { control2.IsSystemSoundsSession() } == S_OK {
                continue;
            }
            let Ok(instance) = (unsafe { control2.GetSessionInstanceIdentifier() }).map(take_co_string) else {
                continue;
            };

            if !self.sessions.iter().any(|s| s.instance == instance) {
                let sink: IAudioSessionEvents = SessionEvents { signal: signal.clone() }.into();
                if unsafe { control.RegisterAudioSessionNotification(&sink) }.is_ok() {
                    self.sessions.push(Session { instance: instance.clone(), control: control.clone(), sink });
                }
            }
            seen.push(instance);

            if unsafe { control.GetState() }? == AudioSessionStateActive {
                // A cross-process session answers AUDCLNT_S_NO_SINGLE_PROCESS
                // (a success code) with its initial process id.
                if let Ok(pid) = unsafe { control2.GetProcessId() } {
                    if pid != 0 {
                        active.push(pid);
                    }
                }
            }
        }

        self.sessions.retain(|s| seen.contains(&s.instance));
        Ok(())
    }
}

impl Drop for Endpoint {
    fn drop(&mut self) {
        self.sessions.clear();
        unsafe {
            let _ = self.manager.UnregisterSessionNotification(&self.sink);
        }
    }
}

pub struct MicTracker {
    enumerator: IMMDeviceEnumerator,
    device_sink: IMMNotificationClient,
    endpoints: Vec<Endpoint>,
    signal: Arc<Signal>,
}

impl MicTracker {
    /// Must be called on an MTA thread.
    pub fn new(signal: Arc<Signal>) -> Result<MicTracker, String> {
        let enumerator: IMMDeviceEnumerator = unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }
            .map_err(|e| format!("CoCreateInstance(MMDeviceEnumerator) failed: {e}"))?;
        let device_sink: IMMNotificationClient = DeviceEvents { signal: signal.clone() }.into();
        unsafe { enumerator.RegisterEndpointNotificationCallback(&device_sink) }
            .map_err(|e| format!("RegisterEndpointNotificationCallback failed: {e}"))?;
        let mut tracker = MicTracker { enumerator, device_sink, endpoints: Vec::new(), signal };
        tracker.refresh_devices()?;
        Ok(tracker)
    }

    fn capture_devices(&self) -> windows::core::Result<Vec<(String, IMMDevice)>> {
        let collection = unsafe { self.enumerator.EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE) }?;
        let count = unsafe { collection.GetCount() }?;
        let mut devices = Vec::with_capacity(count as usize);
        for index in 0..count {
            let Ok(device) = (unsafe { collection.Item(index) }) else {
                continue;
            };
            let Ok(id) = (unsafe { device.GetId() }).map(take_co_string) else {
                continue;
            };
            devices.push((id, device));
        }
        Ok(devices)
    }

    /// Re-enumerates the active capture endpoints: opens new ones, drops the
    /// ones that disappeared. `Err` only when the enumeration itself failed;
    /// an endpoint that cannot be opened is skipped (and reported).
    pub fn refresh_devices(&mut self) -> Result<Vec<String>, String> {
        let devices = self.capture_devices().map_err(|e| format!("EnumAudioEndpoints(eCapture) failed: {e}"))?;
        self.endpoints.retain(|ep| devices.iter().any(|(id, _)| *id == ep.id));
        let mut skipped = Vec::new();
        for (id, device) in devices {
            if self.endpoints.iter().any(|ep| ep.id == id) {
                continue;
            }
            match Endpoint::open(id, &device, &self.signal) {
                Ok(ep) => self.endpoints.push(ep),
                Err(e) => skipped.push(e),
            }
        }
        Ok(skipped)
    }

    /// Process ids with an active capture session on any endpoint (may repeat).
    pub fn scan(&mut self) -> Result<Vec<u32>, String> {
        let mut active = Vec::new();
        let signal = self.signal.clone();
        for ep in &mut self.endpoints {
            ep.scan(&signal, &mut active).map_err(|e| format!("capture session scan failed: {e}"))?;
        }
        Ok(active)
    }
}

impl Drop for MicTracker {
    fn drop(&mut self) {
        self.endpoints.clear();
        unsafe {
            let _ = self.enumerator.UnregisterEndpointNotificationCallback(&self.device_sink);
        }
    }
}
