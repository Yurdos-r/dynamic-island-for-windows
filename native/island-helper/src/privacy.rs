//! `privacy` topic: camera / microphone / location in-use indicators from the
//! HKCU CapabilityAccessManager ConsentStore, ported from
//! `getPrivacyQueryScript` in `src/main/privacy.js`.
//!
//! Event-driven: a watcher thread waits on `RegNotifyChangeKeyValue` for the
//! whole ConsentStore subtree and recomputes on every notification, plus once
//! when the location linger window expires. If notification setup fails it
//! falls back to a 1 s in-process poll.

use std::sync::atomic::{AtomicIsize, Ordering};

use serde_json::{json, Value};
use windows::core::PCWSTR;
use windows::Win32::Foundation::{CloseHandle, ERROR_SUCCESS, HANDLE, WAIT_OBJECT_0};
use windows::Win32::System::Registry::{
    RegCloseKey, RegEnumKeyExW, RegNotifyChangeKeyValue, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER,
    KEY_NOTIFY, KEY_READ, REG_DWORD, REG_NOTIFY_CHANGE_LAST_SET, REG_NOTIFY_CHANGE_NAME, REG_QWORD, REG_VALUE_TYPE,
};
use windows::Win32::System::Threading::{CreateEventW, SetEvent, WaitForMultipleObjects, INFINITE};

use crate::hub::{filetime_now, hub, wide, Topic};

const CONSENT_STORE: &str = r"Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore";

/// Test hook: an alternative HKCU-relative ConsentStore path, so the watch and
/// linger logic can be exercised without touching the real store.
const CONSENT_STORE_ENV: &str = "ISLAND_HELPER_CONSENT_STORE";

fn consent_store_path() -> String {
    std::env::var(CONSENT_STORE_ENV).ok().filter(|p| !p.trim().is_empty()).unwrap_or_else(|| CONSENT_STORE.to_string())
}

/// (output kind, registry key) in the same order as the PowerShell script.
const CAPABILITIES: [(&str, &str); 3] = [("microphone", "microphone"), ("camera", "webcam"), ("location", "location")];

/// 5 s in 100 ns FILETIME ticks. Location reads are momentary, so a capability
/// stays "active" for this long after its last use.
pub const LINGER_TICKS: i64 = 50_000_000;
const MAX_ITEMS: usize = 8;
const FALLBACK_POLL_MS: u32 = 1000;
const MAX_DEPTH: usize = 6;

#[derive(Clone, Debug, PartialEq)]
pub struct RawUsage {
    pub kind: &'static str,
    pub app: String,
    pub start: i64,
    pub stop: i64,
}

/// Snapshot in the shape `normalizePrivacySnapshot` consumes, plus the number
/// of FILETIME ticks until the earliest linger window expires (when a
/// recompute would change the answer without any registry write).
pub fn compute(entries: &[RawUsage], now: i64) -> (Value, Option<i64>) {
    let mut items = Vec::new();
    let mut kinds: Vec<&str> = Vec::new();
    let mut next_expiry: Option<i64> = None;

    for entry in entries {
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
        if !kinds.contains(&entry.kind) {
            kinds.push(entry.kind);
        }
        items.push(json!({ "kind": entry.kind, "app": entry.app, "startedAt": entry.start }));
    }

    let active = !items.is_empty();
    items.truncate(MAX_ITEMS);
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

fn watcher(control: HANDLE) {
    let mut watch: Option<Watch> = None;
    let mut fallback_logged = false;
    let mut needs_arm = true;

    loop {
        if !hub().is_subscribed(Topic::Privacy) {
            watch = None;
            needs_arm = true;
            unsafe {
                let _ = WaitForMultipleObjects(&[control], false, INFINITE);
            }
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

        let force = hub().take_initial(Topic::Privacy);
        let (value, next_expiry) = compute(&read_entries(), filetime_now());
        hub().publish(Topic::Privacy, value, force);

        let mut timeout = next_expiry.map(expiry_wait_ms).unwrap_or(INFINITE);
        if watch.is_none() {
            timeout = timeout.min(FALLBACK_POLL_MS);
            needs_arm = true; // retry opening the watch on the next round
        }

        let handles: Vec<HANDLE> = match &watch {
            Some(w) => vec![control, w.event],
            None => vec![control],
        };
        let wait = unsafe { WaitForMultipleObjects(&handles, false, timeout) };
        if wait.0 == WAIT_OBJECT_0.0 + 1 {
            needs_arm = true;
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

    #[test]
    fn idle_registry_is_inactive() {
        let entries = vec![
            usage("microphone", "NonPackaged", 0, 0),
            usage("camera", "Microsoft.WindowsCamera_8wekyb3d8bbwe", NOW - 900_000_000, NOW - 600_000_000),
        ];
        let (value, expiry) = compute(&entries, NOW);
        assert_eq!(value["available"], true);
        assert_eq!(value["active"], false);
        assert_eq!(value["activeKinds"], json!([]));
        assert_eq!(value["items"], json!([]));
        assert_eq!(expiry, None);
    }

    #[test]
    fn in_use_has_zero_stop() {
        let entries = vec![usage("camera", "C:#Apps#cam.exe", NOW - 10, 0)];
        let (value, expiry) = compute(&entries, NOW);
        assert_eq!(value["active"], true);
        assert_eq!(value["activeKinds"], json!(["camera"]));
        assert_eq!(value["items"][0], json!({"kind": "camera", "app": "C:#Apps#cam.exe", "startedAt": NOW - 10}));
        assert_eq!(expiry, None, "in-use capabilities wait for a registry write, not a timer");
    }

    #[test]
    fn linger_keeps_recent_use_active_and_reports_expiry() {
        let stop = NOW - 20_000_000; // stopped 2 s ago
        let entries = vec![usage("location", "Maps", stop - 100, stop)];
        let (value, expiry) = compute(&entries, NOW);
        assert_eq!(value["active"], true);
        assert_eq!(value["activeKinds"], json!(["location"]));
        assert_eq!(expiry, Some(30_000_001)); // 3 s (+1 tick) left
        assert_eq!(expiry_wait_ms(30_000_001), 3_026);

        // Exactly at the boundary still counts (-le), one tick later does not.
        let entries = vec![usage("location", "Maps", 1, NOW - LINGER_TICKS)];
        assert_eq!(compute(&entries, NOW).0["active"], true);
        let entries = vec![usage("location", "Maps", 1, NOW - LINGER_TICKS - 1)];
        assert_eq!(compute(&entries, NOW).0["active"], false);
    }

    #[test]
    fn kinds_are_unique_in_first_seen_order_and_items_capped() {
        let mut entries = vec![usage("microphone", "a", 5, 0), usage("camera", "b", 5, 0)];
        for i in 0..10 {
            entries.push(usage("microphone", &format!("m{i}"), 5, 0));
        }
        let (value, _) = compute(&entries, NOW);
        assert_eq!(value["activeKinds"], json!(["microphone", "camera"]));
        assert_eq!(value["items"].as_array().unwrap().len(), MAX_ITEMS);
        assert_eq!(value["active"], true);
    }

    #[test]
    fn earliest_expiry_wins() {
        let entries = vec![usage("location", "x", 1, NOW - 10_000_000), usage("microphone", "y", 1, NOW - 40_000_000)];
        let (_, expiry) = compute(&entries, NOW);
        assert_eq!(expiry, Some(10_000_001));
    }

    #[test]
    fn negative_or_missing_start_is_ignored() {
        let entries = vec![usage("camera", "x", -5, 0), usage("camera", "y", 0, 0)];
        assert_eq!(compute(&entries, NOW).0["active"], false);
    }
}
