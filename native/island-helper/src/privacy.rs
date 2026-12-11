//! `privacy` topic: camera / microphone / location in-use indicators, in the
//! shape `normalizePrivacySnapshot` (`src/main/privacy.js`) consumes.
//!
//! Sources, merged by [`merge`]:
//! - **microphone**: active WASAPI capture sessions ([`crate::privacy_mic`]);
//! - **camera**: the Media Foundation sensor activity monitor
//!   ([`crate::privacy_camera`], Windows 10 2004+);
//! - **all three kinds**: the HKCU CapabilityAccessManager ConsentStore
//!   (`LastUsedTimeStart/Stop`), ported from `getPrivacyQueryScript`. Current
//!   Windows 11 builds no longer write microphone/webcam use there (the keys
//!   carry `PersistedInDatabase`), but location still is, and older builds
//!   still record all three, so it stays as the location source and as a
//!   fallback for the other two.
//!
//! Everything runs on one MTA thread and is event-driven: it waits on the
//! subscription event, the live sources' [`Signal`] (raised from COM
//! callbacks) and a `RegNotifyChangeKeyValue` watch on the ConsentStore
//! subtree, plus a timer when a location linger window is open. If the
//! registry watch cannot be set up it falls back to a 1 s poll; a live source
//! that fails is retried with a backoff (5 s doubling to 5 min) while the
//! registry keeps answering for its kind.

use std::sync::atomic::{AtomicIsize, AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use windows::core::PCWSTR;
use windows::Win32::Foundation::{CloseHandle, ERROR_SUCCESS, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};
use windows::Win32::System::Registry::{
    RegCloseKey, RegEnumKeyExW, RegNotifyChangeKeyValue, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER,
    KEY_NOTIFY, KEY_READ, REG_DWORD, REG_NOTIFY_CHANGE_LAST_SET, REG_NOTIFY_CHANGE_NAME, REG_QWORD, REG_VALUE_TYPE,
};
use windows::Win32::System::Threading::{CreateEventW, SetEvent, WaitForMultipleObjects, INFINITE};

use crate::hub::{filetime_now, hub, wide, Topic};
use crate::privacy_camera::{CameraError, CameraMonitor};
use crate::privacy_mic::MicTracker;

const CONSENT_STORE: &str = r"Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore";

/// Test hook: an alternative HKCU-relative ConsentStore path, so the watch and
/// linger logic can be exercised without touching the real store.
const CONSENT_STORE_ENV: &str = "ISLAND_HELPER_CONSENT_STORE";

fn consent_store_path() -> String {
    std::env::var(CONSENT_STORE_ENV).ok().filter(|p| !p.trim().is_empty()).unwrap_or_else(|| CONSENT_STORE.to_string())
}

pub const MICROPHONE: &str = "microphone";
pub const CAMERA: &str = "camera";
pub const LOCATION: &str = "location";

/// (output kind, registry key) in the same order as the PowerShell script.
/// This is also the order items are reported in.
const CAPABILITIES: [(&str, &str); 3] = [(MICROPHONE, "microphone"), (CAMERA, "webcam"), (LOCATION, "location")];

/// 5 s in 100 ns FILETIME ticks. Location reads are momentary, so a registry
/// entry stays "active" for this long after its last use.
pub const LINGER_TICKS: i64 = 50_000_000;
const MAX_ITEMS: usize = 8;
const FALLBACK_POLL_MS: u32 = 1000;
const MAX_DEPTH: usize = 6;
const BACKOFF_MIN: Duration = Duration::from_secs(5);
const BACKOFF_MAX: Duration = Duration::from_secs(300);

/// One registry key's `LastUsedTimeStart/Stop` pair.
#[derive(Clone, Debug, PartialEq)]
pub struct RawUsage {
    pub kind: &'static str,
    pub app: String,
    pub start: i64,
    pub stop: i64,
}

/// One process currently using a device, from a live source.
#[derive(Clone, Debug, PartialEq)]
pub struct LiveUsage {
    pub kind: &'static str,
    /// Full image path (`C:\...\app.exe`), or the exe name when the process
    /// cannot be opened.
    pub app: String,
    /// Package family name of a packaged app: the name its ConsentStore key
    /// has, used to recognise the same app in the registry.
    pub package_family: Option<String>,
    /// FILETIME when this process was first seen using the device.
    pub started_at: i64,
}

fn kind_rank(kind: &str) -> usize {
    CAPABILITIES.iter().position(|(k, _)| *k == kind).unwrap_or(CAPABILITIES.len())
}

/// Registry NonPackaged keys spell paths with `#` (`C:#Program Files#app.exe`).
fn normalize_app(app: &str) -> String {
    app.replace('#', "\\").to_lowercase()
}

fn same_app(a: &str, b: &str) -> bool {
    normalize_app(a) == normalize_app(b)
}

/// Does `live` describe the same app as the registry key name `registry_app`?
fn shadows(live: &LiveUsage, kind: &str, registry_app: &str) -> bool {
    live.kind == kind
        && (same_app(&live.app, registry_app)
            || live.package_family.as_deref().is_some_and(|f| f.eq_ignore_ascii_case(registry_app)))
}

/// Merges the live sources and the registry into the snapshot
/// `normalizePrivacySnapshot` consumes, plus the number of FILETIME ticks
/// until the earliest registry linger window expires (when a recompute would
/// change the answer without any event).
///
/// - Live usages: one item per (kind, app), the earliest `started_at` wins
///   (an app can capture from several processes or devices).
/// - Registry: active when `LastUsedTimeStart > 0` and (`LastUsedTimeStop == 0`
///   or it stopped ≤ 5 s ago). Dropped when a live item already reports the
///   same app for that kind.
/// - Items are ordered microphone, camera, location; within a kind live items
///   (by start time) come before registry items (in registry order).
/// - `activeKinds` is unique in first-seen order; `items` is capped at 8.
pub fn merge(registry: &[RawUsage], live: &[LiveUsage], now: i64) -> (Value, Option<i64>) {
    let mut sorted: Vec<&LiveUsage> = live.iter().collect();
    sorted.sort_by(|a, b| {
        (kind_rank(a.kind), a.started_at, a.app.as_str()).cmp(&(kind_rank(b.kind), b.started_at, b.app.as_str()))
    });
    let mut live_items: Vec<&LiveUsage> = Vec::new();
    for usage in sorted {
        if !live_items.iter().any(|kept| kept.kind == usage.kind && same_app(&kept.app, &usage.app)) {
            live_items.push(usage);
        }
    }

    let mut rows: Vec<(&'static str, &str, i64)> =
        live_items.iter().map(|u| (u.kind, u.app.as_str(), u.started_at)).collect();
    let mut next_expiry: Option<i64> = None;

    for entry in registry {
        if entry.start <= 0 {
            continue;
        }
        let in_use = entry.stop == 0;
        let recently_used = entry.stop > 0 && (now - entry.stop) <= LINGER_TICKS;
        if !(in_use || recently_used) {
            continue;
        }
        if recently_used {
            let remaining = entry.stop + LINGER_TICKS - now + 1;
            next_expiry = Some(next_expiry.map_or(remaining, |cur| cur.min(remaining)));
        }
        if live_items.iter().any(|u| shadows(u, entry.kind, &entry.app)) {
            continue;
        }
        rows.push((entry.kind, entry.app.as_str(), entry.start));
    }

    // Stable: keeps live-before-registry and registry order within a kind.
    rows.sort_by_key(|row| kind_rank(row.0));

    let mut kinds: Vec<&str> = Vec::new();
    for (kind, _, _) in &rows {
        if !kinds.contains(kind) {
            kinds.push(kind);
        }
    }
    let active = !rows.is_empty();
    let items: Vec<Value> = rows
        .iter()
        .take(MAX_ITEMS)
        .map(|(kind, app, start)| json!({ "kind": kind, "app": app, "startedAt": start }))
        .collect();

    let value = json!({
        "available": true,
        "active": active,
        "activeKinds": kinds,
        "items": items,
    });
    (value, next_expiry)
}

/// Milliseconds to wait before the linger window closes (rounded up, plus a
/// small margin so the recompute lands after the boundary).
pub fn expiry_wait_ms(ticks: i64) -> u32 {
    let ms = (ticks.max(0) + 9_999) / 10_000 + 25;
    ms.clamp(1, 60_000) as u32
}

/// Per-process live usage, keyed by (kind, pid). Remembers when each process
/// was first seen and resolves its identity once.
#[derive(Default)]
pub struct LiveTracker {
    entries: Vec<(u32, LiveUsage)>,
}

impl LiveTracker {
    /// Replaces the set of pids using `kind`. Pids still present keep their
    /// `started_at`; new ones get `now` and are resolved with `resolve`
    /// (pid → (app, package family)).
    pub fn update(
        &mut self,
        kind: &'static str,
        pids: &[u32],
        now: i64,
        mut resolve: impl FnMut(u32) -> (String, Option<String>),
    ) {
        self.entries.retain(|(pid, usage)| usage.kind != kind || pids.contains(pid));
        for &pid in pids {
            if self.entries.iter().any(|(p, usage)| *p == pid && usage.kind == kind) {
                continue;
            }
            let (app, package_family) = resolve(pid);
            self.entries.push((pid, LiveUsage { kind, app, package_family, started_at: now }));
        }
    }

    pub fn usages(&self) -> Vec<LiveUsage> {
        self.entries.iter().map(|(_, usage)| usage.clone()).collect()
    }
}

/// Retry schedule for a live source that failed: 5 s, doubling to 5 min.
#[derive(Debug)]
struct Backoff {
    retry_at: Option<Instant>,
    delay: Duration,
}

impl Backoff {
    fn new() -> Backoff {
        Backoff { retry_at: None, delay: BACKOFF_MIN }
    }

    fn due(&self, now: Instant) -> bool {
        self.retry_at.is_none_or(|at| now >= at)
    }

    fn fail(&mut self, now: Instant) {
        self.retry_at = Some(now + self.delay);
        self.delay = (self.delay * 2).min(BACKOFF_MAX);
    }

    fn reset(&mut self) {
        *self = Backoff::new();
    }

    /// Retry after the minimum delay without growing it (an expected
    /// interruption, not a failure).
    fn defer(&mut self, now: Instant) {
        self.retry_at = Some(now + BACKOFF_MIN);
    }

    fn wait_ms(&self, now: Instant) -> Option<u32> {
        self.retry_at.map(|at| (at.saturating_duration_since(now).as_millis() as u64).clamp(1, 600_000) as u32)
    }
}

// ---------------------------------------------------------------------------
// Signal: COM callbacks → privacy thread
// ---------------------------------------------------------------------------

/// Auto-reset event plus "what changed" flags. Raised from COM callbacks on
/// arbitrary threads; the privacy thread takes the flags and does the COM work
/// itself. The event is never closed (the privacy thread lives as long as the
/// process), so a late callback can always raise it safely.
pub struct Signal {
    event: isize,
    flags: AtomicU32,
}

impl Signal {
    /// A capture session was created or changed state.
    pub const MIC: u32 = 1;
    /// A capture endpoint was added, removed or changed state.
    pub const DEVICES: u32 = 2;
    /// A new camera activity report arrived.
    pub const CAMERA: u32 = 4;
    /// The audio service stopped or the session was disconnected: the
    /// microphone tracker's objects are stale.
    pub const RESET: u32 = 16;
    /// Internal to the watcher: re-read the ConsentStore.
    const REGISTRY: u32 = 8;
    const ALL: u32 = Self::MIC | Self::DEVICES | Self::CAMERA | Self::REGISTRY;

    fn new() -> Result<Signal, String> {
        let event = unsafe { CreateEventW(None, false, false, PCWSTR::null()) }
            .map_err(|e| format!("CreateEventW failed: {e}"))?;
        Ok(Signal { event: event.0 as isize, flags: AtomicU32::new(0) })
    }

    pub fn raise(&self, flags: u32) {
        self.flags.fetch_or(flags, Ordering::SeqCst);
        unsafe {
            let _ = SetEvent(self.handle());
        }
    }

    fn take(&self) -> u32 {
        self.flags.swap(0, Ordering::SeqCst)
    }

    fn handle(&self) -> HANDLE {
        HANDLE(self.event as *mut _)
    }
}

// ---------------------------------------------------------------------------
// Live sources (microphone + camera)
// ---------------------------------------------------------------------------

/// Logs `message` unless it is the same as the last one logged for this source.
fn warn_once(last: &mut Option<String>, message: String) {
    if last.as_deref() != Some(message.as_str()) {
        hub().warn("privacy", &message);
        *last = Some(message);
    }
}

struct LiveSources {
    signal: Arc<Signal>,
    mic: Option<MicTracker>,
    mic_backoff: Backoff,
    mic_error: Option<String>,
    camera: Option<CameraMonitor>,
    camera_backoff: Backoff,
    camera_error: Option<String>,
    camera_unsupported: bool,
}

impl LiveSources {
    /// `None` (logged) when this thread cannot host COM: the topic then runs
    /// on the registry alone, as before.
    fn init() -> Option<LiveSources> {
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if hr.is_err() {
            hub().warn("privacy", format!("CoInitializeEx failed: {hr:?}; microphone/camera use the registry only"));
            return None;
        }
        let signal = match Signal::new() {
            Ok(s) => Arc::new(s),
            Err(e) => {
                hub().warn("privacy", format!("{e}; microphone/camera use the registry only"));
                return None;
            }
        };
        Some(LiveSources {
            signal,
            mic: None,
            mic_backoff: Backoff::new(),
            mic_error: None,
            camera: None,
            camera_backoff: Backoff::new(),
            camera_error: None,
            camera_unsupported: false,
        })
    }

    /// Unsubscribed: release every COM registration.
    fn stop(&mut self) {
        self.mic = None;
        self.camera = None;
        self.mic_backoff.reset();
        self.camera_backoff.reset();
        self.signal.take();
    }

    fn fail_mic(&mut self, error: String, now: Instant) {
        self.mic = None;
        self.mic_backoff.fail(now);
        warn_once(&mut self.mic_error, format!("{error}; microphone falls back to the registry, retrying"));
    }

    /// Starts the sources that are not running (and not backing off).
    /// Returns the flags that need a scan because a source just started.
    fn ensure(&mut self, now: Instant) -> u32 {
        let mut started = 0;
        if self.mic.is_none() && self.mic_backoff.due(now) {
            match MicTracker::new(self.signal.clone()) {
                Ok(mic) => {
                    self.mic = Some(mic);
                    self.mic_backoff.reset();
                    self.mic_error = None;
                    started |= Signal::MIC;
                }
                Err(e) => self.fail_mic(e, now),
            }
        }
        if self.camera.is_none() && !self.camera_unsupported && self.camera_backoff.due(now) {
            match CameraMonitor::start(self.signal.clone()) {
                Ok(camera) => {
                    self.camera = Some(camera);
                    self.camera_backoff.reset();
                    self.camera_error = None;
                    started |= Signal::CAMERA;
                }
                Err(CameraError::Unsupported(e)) => {
                    self.camera_unsupported = true;
                    hub().warn("privacy", format!("{e}; camera uses the registry only"));
                }
                Err(CameraError::Failed(e)) => {
                    self.camera_backoff.fail(now);
                    warn_once(&mut self.camera_error, format!("{e}; camera falls back to the registry, retrying"));
                }
            }
        }
        started
    }

    /// Re-reads whatever `pending` says changed into `tracker`.
    fn refresh(&mut self, pending: u32, tracker: &mut LiveTracker, now: i64) {
        let instant = Instant::now();
        if pending & Signal::RESET != 0 && self.mic.is_some() {
            // Give the audio service time to come back before rebuilding.
            self.mic = None;
            self.mic_backoff.defer(instant);
        }
        if pending & Signal::DEVICES != 0 {
            let result = self.mic.as_mut().map(|mic| mic.refresh_devices());
            match result {
                Some(Ok(skipped)) => {
                    for e in skipped {
                        warn_once(&mut self.mic_error, e);
                    }
                }
                Some(Err(e)) => self.fail_mic(e, instant),
                None => {}
            }
        }
        if pending & (Signal::MIC | Signal::DEVICES) != 0 {
            let result = self.mic.as_mut().map(|mic| mic.scan());
            let pids = match result {
                Some(Ok(pids)) => pids,
                Some(Err(e)) => {
                    self.fail_mic(e, instant);
                    Vec::new()
                }
                None => Vec::new(),
            };
            tracker.update(MICROPHONE, &pids, now, crate::process::identity);
        }
        if pending & Signal::CAMERA != 0 {
            let pids = self.camera.as_ref().map(|c| c.active_pids()).unwrap_or_default();
            tracker.update(CAMERA, &pids, now, crate::process::identity);
        }
    }

    /// Milliseconds until a failed source should be retried, if any.
    fn retry_wait_ms(&self, now: Instant) -> Option<u32> {
        let mic = if self.mic.is_none() { self.mic_backoff.wait_ms(now) } else { None };
        let camera =
            if self.camera.is_none() && !self.camera_unsupported { self.camera_backoff.wait_ms(now) } else { None };
        match (mic, camera) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        }
    }
}

// ---------------------------------------------------------------------------
// Registry (ConsentStore)
// ---------------------------------------------------------------------------

struct Key(HKEY);

impl Drop for Key {
    fn drop(&mut self) {
        unsafe {
            let _ = RegCloseKey(self.0);
        }
    }
}

fn open_key(parent: HKEY, path: &str, access: windows::Win32::System::Registry::REG_SAM_FLAGS) -> Option<Key> {
    let path_w = wide(path);
    let mut out = HKEY::default();
    let status = unsafe { RegOpenKeyExW(parent, PCWSTR(path_w.as_ptr()), Some(0), access, &mut out) };
    (status == ERROR_SUCCESS).then_some(Key(out))
}

/// `Convert-ToInt64` on a registry value: QWORD/DWORD as integers, else 0.
fn read_i64(key: HKEY, name: &str) -> i64 {
    let name_w = wide(name);
    let mut kind = REG_VALUE_TYPE::default();
    let mut data = [0u8; 8];
    let mut size = data.len() as u32;
    let status = unsafe {
        RegQueryValueExW(key, PCWSTR(name_w.as_ptr()), None, Some(&mut kind), Some(data.as_mut_ptr()), Some(&mut size))
    };
    if status != ERROR_SUCCESS {
        return 0;
    }
    if kind == REG_QWORD && size == 8 {
        i64::from_le_bytes(data)
    } else if kind == REG_DWORD && size >= 4 {
        u32::from_le_bytes([data[0], data[1], data[2], data[3]]) as i64
    } else {
        0
    }
}

fn subkey_names(key: HKEY) -> Vec<String> {
    let mut names = Vec::new();
    let mut index = 0u32;
    loop {
        let mut buf = [0u16; 512];
        let mut len = buf.len() as u32;
        let status = unsafe {
            RegEnumKeyExW(key, index, Some(windows::core::PWSTR(buf.as_mut_ptr())), &mut len, None, None, None, None)
        };
        if status != ERROR_SUCCESS {
            break;
        }
        names.push(String::from_utf16_lossy(&buf[..len as usize]));
        index += 1;
    }
    names
}

/// `Get-ChildItem -Recurse`: every descendant key (not the capability key
/// itself), depth-first.
fn collect(kind: &'static str, key: HKEY, depth: usize, out: &mut Vec<RawUsage>) {
    if depth > MAX_DEPTH {
        return;
    }
    for name in subkey_names(key) {
        let Some(child) = open_key(key, &name, KEY_READ) else {
            continue;
        };
        out.push(RawUsage {
            kind,
            start: read_i64(child.0, "LastUsedTimeStart"),
            stop: read_i64(child.0, "LastUsedTimeStop"),
            app: name,
        });
        collect(kind, child.0, depth + 1, out);
    }
}

fn read_entries() -> Vec<RawUsage> {
    let mut entries = Vec::new();
    let Some(store) = open_key(HKEY_CURRENT_USER, &consent_store_path(), KEY_READ) else {
        return entries;
    };
    for (kind, key_name) in CAPABILITIES {
        if let Some(cap) = open_key(store.0, key_name, KEY_READ) {
            collect(kind, cap.0, 0, &mut entries);
        }
    }
    entries
}

struct Watch {
    key: Key,
    event: HANDLE,
}

impl Drop for Watch {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.event);
        }
    }
}

fn open_watch() -> Result<Watch, String> {
    let key = open_key(HKEY_CURRENT_USER, &consent_store_path(), KEY_NOTIFY | KEY_READ)
        .ok_or_else(|| "cannot open ConsentStore for notification".to_string())?;
    let event =
        unsafe { CreateEventW(None, false, false, PCWSTR::null()) }.map_err(|e| format!("CreateEventW failed: {e}"))?;
    Ok(Watch { key, event })
}

fn arm(watch: &Watch) -> Result<(), String> {
    let status = unsafe {
        RegNotifyChangeKeyValue(
            watch.key.0,
            true,
            REG_NOTIFY_CHANGE_NAME | REG_NOTIFY_CHANGE_LAST_SET,
            Some(watch.event),
            true,
        )
    };
    if status == ERROR_SUCCESS {
        Ok(())
    } else {
        Err(format!("RegNotifyChangeKeyValue failed: {}", status.0))
    }
}

// ---------------------------------------------------------------------------
// Watcher thread
// ---------------------------------------------------------------------------

static CONTROL_EVENT: AtomicIsize = AtomicIsize::new(0);

/// Wakes the watcher thread after a subscribe/unsubscribe.
pub fn notify_subscription_changed() {
    let raw = CONTROL_EVENT.load(Ordering::SeqCst);
    if raw != 0 {
        unsafe {
            let _ = SetEvent(HANDLE(raw as *mut _));
        }
    }
}

pub fn start() {
    let control = match unsafe { CreateEventW(None, false, false, PCWSTR::null()) } {
        Ok(h) => h,
        Err(e) => {
            hub().warn("privacy", format!("CreateEventW failed: {e}"));
            return;
        }
    };
    CONTROL_EVENT.store(control.0 as isize, Ordering::SeqCst);
    let control_raw = control.0 as isize;
    let _ = std::thread::Builder::new().name("privacy".into()).spawn(move || watcher(HANDLE(control_raw as *mut _)));
}

fn watcher(control: HANDLE) {
    let mut live = LiveSources::init();
    let mut tracker = LiveTracker::default();
    let mut registry: Vec<RawUsage> = Vec::new();
    let mut watch: Option<Watch> = None;
    let mut fallback_logged = false;
    let mut needs_arm = true;
    let mut pending = Signal::ALL;

    loop {
        if !hub().is_subscribed(Topic::Privacy) {
            watch = None;
            needs_arm = true;
            if let Some(live) = &mut live {
                live.stop();
            }
            tracker = LiveTracker::default();
            registry.clear();
            unsafe {
                let _ = WaitForMultipleObjects(&[control], false, INFINITE);
            }
            pending = Signal::ALL;
            continue;
        }

        // (Re)arm the one-shot notification *before* reading so no change
        // between the read and the next wait is lost.
        if needs_arm {
            if watch.is_none() {
                match open_watch() {
                    Ok(w) => watch = Some(w),
                    Err(e) => {
                        if !fallback_logged {
                            hub().warn("privacy", format!("{e}; falling back to 1s poll"));
                            fallback_logged = true;
                        }
                    }
                }
            }
            if let Some(w) = &watch {
                if let Err(e) = arm(w) {
                    if !fallback_logged {
                        hub().warn("privacy", format!("{e}; falling back to 1s poll"));
                        fallback_logged = true;
                    }
                    watch = None;
                }
            }
            needs_arm = false;
        }

        let now = filetime_now();
        if let Some(live) = &mut live {
            // Take the flags before scanning: a callback that fires during the
            // scan sets the event again and we come straight back.
            pending |= live.signal.take();
            pending |= live.ensure(Instant::now());
            live.refresh(pending, &mut tracker, now);
        }
        if pending & Signal::REGISTRY != 0 {
            registry = read_entries();
        }
        pending = 0;

        let force = hub().take_initial(Topic::Privacy);
        let (value, next_expiry) = merge(&registry, &tracker.usages(), now);
        hub().publish(Topic::Privacy, value, force);

        let mut timeout = next_expiry.map(expiry_wait_ms).unwrap_or(INFINITE);
        if watch.is_none() {
            timeout = timeout.min(FALLBACK_POLL_MS);
            needs_arm = true; // retry opening the watch on the next round
        }
        if let Some(ms) = live.as_ref().and_then(|l| l.retry_wait_ms(Instant::now())) {
            timeout = timeout.min(ms);
        }

        let mut handles = vec![control];
        if let Some(live) = &live {
            handles.push(live.signal.handle());
        }
        let watch_index = watch.as_ref().map(|w| {
            handles.push(w.event);
            handles.len() - 1
        });

        let wait = unsafe { WaitForMultipleObjects(&handles, false, timeout) };
        if wait == WAIT_TIMEOUT {
            // A linger window closed, the fallback poll, or a source retry.
            pending |= Signal::REGISTRY;
        } else {
            let index = wait.0.wrapping_sub(WAIT_OBJECT_0.0) as usize;
            if index == 0 {
                // (Re)subscribed: report a fresh picture.
                pending |= Signal::ALL;
            } else if Some(index) == watch_index {
                pending |= Signal::REGISTRY;
                needs_arm = true;
            }
            // The live signal's flags are taken at the top of the loop.
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 134_000_000_000_000_000;

    fn usage(kind: &'static str, app: &str, start: i64, stop: i64) -> RawUsage {
        RawUsage { kind, app: app.to_string(), start, stop }
    }

    fn live(kind: &'static str, app: &str, family: Option<&str>, started_at: i64) -> LiveUsage {
        LiveUsage { kind, app: app.to_string(), package_family: family.map(str::to_string), started_at }
    }

    fn registry_only(entries: &[RawUsage], now: i64) -> (Value, Option<i64>) {
        merge(entries, &[], now)
    }

    #[test]
    fn idle_registry_is_inactive() {
        let entries = vec![
            usage("microphone", "NonPackaged", 0, 0),
            usage("camera", "Microsoft.WindowsCamera_8wekyb3d8bbwe", NOW - 900_000_000, NOW - 600_000_000),
        ];
        let (value, expiry) = registry_only(&entries, NOW);
        assert_eq!(
            value,
            json!({"available": true, "active": false, "activeKinds": [], "items": []}),
            "exact shape, no extra fields"
        );
        assert_eq!(expiry, None);
    }

    #[test]
    fn in_use_has_zero_stop() {
        let entries = vec![usage("camera", "C:#Apps#cam.exe", NOW - 10, 0)];
        let (value, expiry) = registry_only(&entries, NOW);
        assert_eq!(value["active"], true);
        assert_eq!(value["activeKinds"], json!(["camera"]));
        assert_eq!(value["items"][0], json!({"kind": "camera", "app": "C:#Apps#cam.exe", "startedAt": NOW - 10}));
        assert_eq!(expiry, None, "in-use capabilities wait for a registry write, not a timer");
    }

    #[test]
    fn linger_keeps_recent_use_active_and_reports_expiry() {
        let stop = NOW - 20_000_000; // stopped 2 s ago
        let entries = vec![usage("location", "Maps", stop - 100, stop)];
        let (value, expiry) = registry_only(&entries, NOW);
        assert_eq!(value["active"], true);
        assert_eq!(value["activeKinds"], json!(["location"]));
        assert_eq!(expiry, Some(30_000_001)); // 3 s (+1 tick) left
        assert_eq!(expiry_wait_ms(30_000_001), 3_026);

        // Exactly at the boundary still counts (-le), one tick later does not.
        let entries = vec![usage("location", "Maps", 1, NOW - LINGER_TICKS)];
        assert_eq!(registry_only(&entries, NOW).0["active"], true);
        let entries = vec![usage("location", "Maps", 1, NOW - LINGER_TICKS - 1)];
        assert_eq!(registry_only(&entries, NOW).0["active"], false);
    }

    #[test]
    fn kinds_are_unique_in_first_seen_order_and_items_capped() {
        let mut entries = vec![usage("microphone", "a", 5, 0), usage("camera", "b", 5, 0)];
        for i in 0..10 {
            entries.push(usage("microphone", &format!("m{i}"), 5, 0));
        }
        let (value, _) = registry_only(&entries, NOW);
        assert_eq!(value["activeKinds"], json!(["microphone", "camera"]), "kinds count items past the cap");
        assert_eq!(value["items"].as_array().unwrap().len(), MAX_ITEMS);
        assert_eq!(value["active"], true);
    }

    #[test]
    fn earliest_expiry_wins() {
        let entries = vec![usage("location", "x", 1, NOW - 10_000_000), usage("microphone", "y", 1, NOW - 40_000_000)];
        let (_, expiry) = registry_only(&entries, NOW);
        assert_eq!(expiry, Some(10_000_001));
    }

    #[test]
    fn negative_or_missing_start_is_ignored() {
        let entries = vec![usage("camera", "x", -5, 0), usage("camera", "y", 0, 0)];
        assert_eq!(registry_only(&entries, NOW).0["active"], false);
    }

    #[test]
    fn live_only_reports_each_kind() {
        let live = vec![
            live(CAMERA, r"C:\Program Files\WindowsApps\Cam\WindowsCamera.exe", Some("Cam_8wekyb3d8bbwe"), NOW - 5),
            live(MICROPHONE, r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe", None, NOW - 9),
        ];
        let (value, expiry) = merge(&[], &live, NOW);
        assert_eq!(
            value,
            json!({
                "available": true,
                "active": true,
                "activeKinds": ["microphone", "camera"],
                "items": [
                    {"kind": "microphone", "app": r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe", "startedAt": NOW - 9},
                    {"kind": "camera", "app": r"C:\Program Files\WindowsApps\Cam\WindowsCamera.exe", "startedAt": NOW - 5},
                ],
            })
        );
        assert_eq!(expiry, None, "live items need no timer");
    }

    #[test]
    fn live_dedupes_one_app_with_several_processes_keeping_earliest_start() {
        let live = vec![
            live(MICROPHONE, r"C:\Apps\Chrome\chrome.exe", None, NOW - 3),
            live(MICROPHONE, r"c:\apps\chrome\CHROME.EXE", None, NOW - 7),
            live(CAMERA, r"C:\Apps\Chrome\chrome.exe", None, NOW - 3),
        ];
        let (value, _) = merge(&[], &live, NOW);
        let items = value["items"].as_array().unwrap();
        assert_eq!(items.len(), 2, "same app per kind is one item; other kinds stay separate");
        assert_eq!(items[0]["kind"], "microphone");
        assert_eq!(items[0]["startedAt"], NOW - 7);
        assert_eq!(items[1]["kind"], "camera");
    }

    #[test]
    fn registry_entry_for_a_live_app_is_dropped() {
        let registry = vec![
            usage(MICROPHONE, "C:#Apps#Chrome#chrome.exe", NOW - 100, 0),
            usage(CAMERA, "Microsoft.WindowsCamera_8wekyb3d8bbwe", NOW - 100, 0),
            usage(MICROPHONE, "C:#Apps#other.exe", NOW - 100, 0),
        ];
        let live = vec![
            live(MICROPHONE, r"C:\Apps\Chrome\chrome.exe", None, NOW - 2),
            live(
                CAMERA,
                r"C:\Program Files\WindowsApps\Microsoft.WindowsCamera_2025.1.0.0_x64__8wekyb3d8bbwe\WindowsCamera.exe",
                Some("Microsoft.WindowsCamera_8wekyb3d8bbwe"),
                NOW - 2,
            ),
        ];
        let (value, _) = merge(&registry, &live, NOW);
        let apps: Vec<&str> = value["items"].as_array().unwrap().iter().map(|i| i["app"].as_str().unwrap()).collect();
        assert_eq!(
            apps,
            vec![
                r"C:\Apps\Chrome\chrome.exe",
                "C:#Apps#other.exe",
                r"C:\Program Files\WindowsApps\Microsoft.WindowsCamera_2025.1.0.0_x64__8wekyb3d8bbwe\WindowsCamera.exe",
            ],
            "path match (# vs \\, case) and package family match both dedupe; live first within a kind"
        );
    }

    #[test]
    fn registry_only_shadowed_for_the_same_kind() {
        // The camera app using the microphone does not hide its webcam key.
        let registry = vec![usage(CAMERA, "Cam_8wekyb3d8bbwe", NOW - 100, 0)];
        let live = vec![live(MICROPHONE, r"C:\X\Cam.exe", Some("Cam_8wekyb3d8bbwe"), NOW)];
        let (value, _) = merge(&registry, &live, NOW);
        assert_eq!(value["activeKinds"], json!(["microphone", "camera"]));
        assert_eq!(value["items"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn location_linger_survives_alongside_live_sources() {
        let registry = vec![usage(LOCATION, "Maps", NOW - 30_000_000, NOW - 10_000_000)];
        let live = vec![live(MICROPHONE, r"C:\a.exe", None, NOW)];
        let (value, expiry) = merge(&registry, &live, NOW);
        assert_eq!(value["activeKinds"], json!(["microphone", "location"]));
        assert_eq!(expiry, Some(40_000_001));
    }

    #[test]
    fn shadowed_lingering_entry_still_schedules_its_expiry() {
        // When the live item goes away the registry entry shows through until
        // its own linger ends, so the timer must already be armed.
        let registry = vec![usage(MICROPHONE, "C:#a.exe", NOW - 30_000_000, NOW - 10_000_000)];
        let live = vec![live(MICROPHONE, r"C:\a.exe", None, NOW)];
        let (value, expiry) = merge(&registry, &live, NOW);
        assert_eq!(value["items"].as_array().unwrap().len(), 1);
        assert_eq!(expiry, Some(40_000_001));
    }

    #[test]
    fn items_are_grouped_by_kind_with_live_first() {
        let registry = vec![usage(LOCATION, "Maps", NOW - 1, 0), usage(MICROPHONE, "C:#reg.exe", NOW - 1000, 0)];
        let live = vec![live(CAMERA, r"C:\cam.exe", None, NOW - 50), live(MICROPHONE, r"C:\mic.exe", None, NOW - 1)];
        let (value, _) = merge(&registry, &live, NOW);
        let apps: Vec<&str> = value["items"].as_array().unwrap().iter().map(|i| i["app"].as_str().unwrap()).collect();
        assert_eq!(apps, vec![r"C:\mic.exe", "C:#reg.exe", r"C:\cam.exe", "Maps"]);
        assert_eq!(value["activeKinds"], json!(["microphone", "camera", "location"]));
    }

    #[test]
    fn merge_is_stable_for_unchanged_input_order() {
        // Change detection compares the JSON text, so live input order (which
        // follows device/session enumeration) must not leak into the output.
        let a = vec![live(MICROPHONE, r"C:\b.exe", None, NOW), live(MICROPHONE, r"C:\a.exe", None, NOW)];
        let b = vec![a[1].clone(), a[0].clone()];
        assert_eq!(merge(&[], &a, NOW).0, merge(&[], &b, NOW).0);
    }

    #[test]
    fn tracker_keeps_start_time_and_resolves_once() {
        let mut tracker = LiveTracker::default();
        let mut resolved = Vec::new();
        let mut resolve = |pid: u32| {
            resolved.push(pid);
            (format!(r"C:\p{pid}.exe"), None)
        };

        tracker.update(MICROPHONE, &[10, 20, 10], NOW, &mut resolve);
        tracker.update(MICROPHONE, &[20, 30], NOW + 100, &mut resolve);
        assert_eq!(resolved, vec![10, 20, 30], "each pid resolved once, duplicates ignored");

        let usages = tracker.usages();
        assert_eq!(usages.len(), 2, "pid 10 stopped");
        let p20 = usages.iter().find(|u| u.app == r"C:\p20.exe").unwrap();
        assert_eq!(p20.started_at, NOW, "still active: keeps its first-seen time");
        let p30 = usages.iter().find(|u| u.app == r"C:\p30.exe").unwrap();
        assert_eq!(p30.started_at, NOW + 100);
    }

    #[test]
    fn tracker_kinds_are_independent() {
        let mut tracker = LiveTracker::default();
        let resolve = |pid: u32| (format!("p{pid}"), None);
        tracker.update(MICROPHONE, &[1], NOW, resolve);
        tracker.update(CAMERA, &[1], NOW, resolve);
        tracker.update(MICROPHONE, &[], NOW, resolve);
        let usages = tracker.usages();
        assert_eq!(usages.len(), 1);
        assert_eq!(usages[0].kind, CAMERA);
    }

    #[test]
    fn backoff_doubles_to_a_cap_and_resets() {
        let t0 = Instant::now();
        let mut b = Backoff::new();
        assert!(b.due(t0));
        assert_eq!(b.wait_ms(t0), None);

        b.fail(t0);
        assert!(!b.due(t0));
        assert!(b.due(t0 + Duration::from_secs(5)));
        assert_eq!(b.wait_ms(t0), Some(5_000));

        for _ in 0..10 {
            b.fail(t0);
        }
        assert_eq!(b.wait_ms(t0), Some(300_000), "capped at 5 min");

        b.reset();
        assert!(b.due(t0));
        assert_eq!(b.wait_ms(t0), None);

        b.fail(t0);
        b.fail(t0);
        b.defer(t0);
        assert_eq!(b.wait_ms(t0), Some(5_000), "defer waits the minimum");
        b.fail(t0);
        assert_eq!(b.wait_ms(t0), Some(20_000), "and does not reset the growth");
    }
}
