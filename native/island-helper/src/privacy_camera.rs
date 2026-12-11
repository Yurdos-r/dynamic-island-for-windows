//! Camera source for the `privacy` topic: the Media Foundation sensor
//! activity monitor (`MFCreateSensorActivityMonitor`, Windows 10 2004+).
//!
//! The monitor calls `OnActivitiesReport` on an MF worker thread whenever
//! camera use changes; each report lists, per camera, the processes using it
//! and whether they are streaming. The callback stores the streaming pids and
//! raises [`Signal::CAMERA`]; the privacy thread reads them with
//! [`CameraMonitor::active_pids`].
//!
//! The monitor needs the MF platform started (`MFStartup`, else it fails with
//! `MF_E_SHUTDOWN`). `MFStartup`/`MFShutdown` and
//! `MFCreateSensorActivityMonitor` are resolved at run time: a static import
//! from `mfplat.dll` / `mfsensorgroup.dll` would stop the whole helper from
//! loading on builds that lack them (and on N editions without the Media
//! Feature Pack).

use std::ffi::c_void;
use std::sync::{Arc, Mutex};

use windows::core::{implement, w, Interface, HRESULT};
use windows::Win32::Foundation::HMODULE;
use windows::Win32::Media::MediaFoundation::{
    IMFSensorActivitiesReport, IMFSensorActivitiesReportCallback, IMFSensorActivitiesReportCallback_Impl,
    IMFSensorActivityMonitor, MFSTARTUP_LITE, MF_VERSION,
};
use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32};

use crate::privacy::Signal;

type CreateMonitorFn = unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> HRESULT;
type MfStartupFn = unsafe extern "system" fn(u32, u32) -> HRESULT;
type MfShutdownFn = unsafe extern "system" fn() -> HRESULT;
type FarProc = unsafe extern "system" fn() -> isize;

/// Why the monitor could not be started.
pub enum CameraError {
    /// This Windows build has no sensor activity monitor; do not retry.
    Unsupported(String),
    /// Creation or `Start` failed; worth retrying later.
    Failed(String),
}

/// Loads a System32 DLL; it stays loaded for the life of the process.
fn system_dll(name: windows::core::PCWSTR, label: &str) -> Result<HMODULE, String> {
    unsafe { LoadLibraryExW(name, None, LOAD_LIBRARY_SEARCH_SYSTEM32) }
        .map_err(|e| format!("{label} not available: {e}"))
}

fn export(module: HMODULE, name: windows::core::PCSTR, label: &str) -> Result<FarProc, String> {
    unsafe { GetProcAddress(module, name) }.ok_or_else(|| format!("{label} not exported"))
}

fn create_monitor_fn() -> Result<CreateMonitorFn, String> {
    let module = system_dll(w!("mfsensorgroup.dll"), "mfsensorgroup.dll")?;
    let proc = export(
        module,
        windows::core::s!("MFCreateSensorActivityMonitor"),
        "MFCreateSensorActivityMonitor (needs Windows 10 2004+)",
    )?;
    Ok(unsafe { std::mem::transmute::<FarProc, CreateMonitorFn>(proc) })
}

/// One `MFStartup` reference, released with `MFShutdown` on drop.
struct MfPlatform {
    shutdown: MfShutdownFn,
}

impl MfPlatform {
    fn start() -> Result<MfPlatform, CameraError> {
        let module = system_dll(w!("mfplat.dll"), "mfplat.dll").map_err(CameraError::Unsupported)?;
        let startup = export(module, windows::core::s!("MFStartup"), "MFStartup").map_err(CameraError::Unsupported)?;
        let shutdown =
            export(module, windows::core::s!("MFShutdown"), "MFShutdown").map_err(CameraError::Unsupported)?;
        let (startup, shutdown) = unsafe {
            (
                std::mem::transmute::<FarProc, MfStartupFn>(startup),
                std::mem::transmute::<FarProc, MfShutdownFn>(shutdown),
            )
        };
        unsafe { startup(MF_VERSION, MFSTARTUP_LITE) }
            .ok()
            .map_err(|e| CameraError::Failed(format!("MFStartup failed: {e}")))?;
        Ok(MfPlatform { shutdown })
    }
}

impl Drop for MfPlatform {
    fn drop(&mut self) {
        unsafe {
            let _ = (self.shutdown)();
        }
    }
}

struct Shared {
    pids: Mutex<Vec<u32>>,
    signal: Arc<Signal>,
}

/// Pids that are streaming from any camera in `report`.
fn streaming_pids(report: &IMFSensorActivitiesReport) -> windows::core::Result<Vec<u32>> {
    let mut pids = Vec::new();
    let devices = unsafe { report.GetCount() }?;
    for d in 0..devices {
        let Ok(device) = (unsafe { report.GetActivityReport(d) }) else {
            continue;
        };
        let Ok(processes) = (unsafe { device.GetProcessCount() }) else {
            continue;
        };
        for p in 0..processes {
            let Ok(activity) = (unsafe { device.GetProcessActivity(p) }) else {
                continue;
            };
            let streaming = unsafe { activity.GetStreamingState() }.map(|b| b.as_bool()).unwrap_or(false);
            if !streaming {
                continue;
            }
            if let Ok(pid) = unsafe { activity.GetProcessId() } {
                if pid != 0 && !pids.contains(&pid) {
                    pids.push(pid);
                }
            }
        }
    }
    Ok(pids)
}

#[implement(IMFSensorActivitiesReportCallback)]
struct ReportSink {
    shared: Arc<Shared>,
}

impl IMFSensorActivitiesReportCallback_Impl for ReportSink_Impl {
    fn OnActivitiesReport(
        &self,
        report: windows::core::Ref<'_, IMFSensorActivitiesReport>,
    ) -> windows::core::Result<()> {
        // A report is the complete current picture, so an unreadable one is
        // treated as "nobody streaming" rather than keeping stale pids.
        let pids = report.ok().and_then(streaming_pids).unwrap_or_default();
        if let Ok(mut slot) = self.shared.pids.lock() {
            *slot = pids;
        }
        self.shared.signal.raise(Signal::CAMERA);
        Ok(())
    }
}

pub struct CameraMonitor {
    monitor: IMFSensorActivityMonitor,
    shared: Arc<Shared>,
    /// Declared last: fields drop in order, so `MFShutdown` runs after the
    /// monitor is stopped and released.
    _platform: MfPlatform,
}

impl CameraMonitor {
    pub fn start(signal: Arc<Signal>) -> Result<CameraMonitor, CameraError> {
        let create = create_monitor_fn().map_err(CameraError::Unsupported)?;
        let platform = MfPlatform::start()?;
        let shared = Arc::new(Shared { pids: Mutex::new(Vec::new()), signal });
        let sink: IMFSensorActivitiesReportCallback = ReportSink { shared: shared.clone() }.into();

        let mut raw: *mut c_void = std::ptr::null_mut();
        unsafe { create(sink.as_raw(), &mut raw) }
            .ok()
            .map_err(|e| CameraError::Failed(format!("MFCreateSensorActivityMonitor failed: {e}")))?;
        if raw.is_null() {
            return Err(CameraError::Failed("MFCreateSensorActivityMonitor returned null".into()));
        }
        let monitor = unsafe { IMFSensorActivityMonitor::from_raw(raw) };
        unsafe { monitor.Start() }
            .map_err(|e| CameraError::Failed(format!("IMFSensorActivityMonitor::Start failed: {e}")))?;
        Ok(CameraMonitor { monitor, shared, _platform: platform })
    }

    /// Pids streaming from a camera as of the latest report.
    pub fn active_pids(&self) -> Vec<u32> {
        self.shared.pids.lock().map(|p| p.clone()).unwrap_or_default()
    }
}

impl Drop for CameraMonitor {
    fn drop(&mut self) {
        unsafe {
            let _ = self.monitor.Stop();
        }
    }
}
