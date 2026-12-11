//! `clipboard` topic: text from WM_CLIPBOARDUPDATE, honoring the formats that
//! password managers and other apps use to opt out of clipboard monitors.
//! Replaces `src/main/native-clipboard-helper.ps1`. No dedupe here: the main
//! process owns duplicate/prompt policy.

use serde_json::{json, Value};
use windows::core::w;
use windows::Win32::Foundation::{HGLOBAL, HWND};
use windows::Win32::System::DataExchange::{
    CloseClipboard, GetClipboardData, GetClipboardSequenceNumber, IsClipboardFormatAvailable, OpenClipboard,
    RegisterClipboardFormatW,
};
use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};

use crate::hub::now_ms;

const CF_UNICODETEXT: u32 = 13;
const TRANSPORT: &str = "win32-clipboard-listener";
const OPEN_RETRIES: u32 = 5;
const OPEN_RETRY_DELAY_MS: u64 = 20;

#[derive(Clone, Copy, Default)]
pub struct Formats {
    exclude_monitor: u32,
    viewer_ignore: u32,
    can_include_history: u32,
}

impl Formats {
    pub fn register() -> Formats {
        unsafe {
            Formats {
                exclude_monitor: RegisterClipboardFormatW(w!("ExcludeClipboardContentFromMonitorProcessing")),
                viewer_ignore: RegisterClipboardFormatW(w!("Clipboard Viewer Ignore")),
                can_include_history: RegisterClipboardFormatW(w!("CanIncludeInClipboardHistory")),
            }
        }
    }
}

fn has_format(format: u32) -> bool {
    format != 0 && unsafe { IsClipboardFormatAvailable(format) }.is_ok()
}

pub fn sequence() -> u32 {
    unsafe { GetClipboardSequenceNumber() }
}

/// Initial state on subscribe: the sequence number only. Reporting the text
/// that was already on the clipboard would make the app prompt for it.
pub fn initial_value() -> Value {
    json!({ "sequence": sequence(), "initial": true, "transport": TRANSPORT, "updatedAt": now_ms() })
}

fn excluded_value(sequence: u32) -> Value {
    json!({ "excluded": true, "sequence": sequence, "transport": TRANSPORT, "updatedAt": now_ms() })
}

/// Decides what the topic reports for text read from the clipboard:
/// whitespace-only or empty text is ignored, like the PowerShell helper.
pub fn text_value(text: &str, sequence: u32) -> Option<Value> {
    if text.trim().is_empty() {
        return None;
    }
    Some(json!({ "text": text, "sequence": sequence, "transport": TRANSPORT, "updatedAt": now_ms() }))
}

/// Reads a NUL-terminated UTF-16 global, bounded by the allocation size.
unsafe fn read_global_utf16(handle: HGLOBAL) -> Option<String> {
    let ptr = GlobalLock(handle) as *const u16;
    if ptr.is_null() {
        return None;
    }
    let max_units = GlobalSize(handle) / 2;
    let units = std::slice::from_raw_parts(ptr, max_units);
    let len = units.iter().position(|&c| c == 0).unwrap_or(max_units);
    let text = String::from_utf16_lossy(&units[..len]);
    let _ = GlobalUnlock(handle);
    Some(text)
}

unsafe fn read_global_dword(handle: HGLOBAL) -> Option<u32> {
    let ptr = GlobalLock(handle) as *const u8;
    if ptr.is_null() {
        return None;
    }
    let value = if GlobalSize(handle) >= 4 { Some(std::ptr::read_unaligned(ptr as *const u32)) } else { None };
    let _ = GlobalUnlock(handle);
    value
}

fn open_with_retry(owner: HWND) -> bool {
    for attempt in 0..OPEN_RETRIES {
        if unsafe { OpenClipboard(Some(owner)) }.is_ok() {
            return true;
        }
        if attempt + 1 < OPEN_RETRIES {
            std::thread::sleep(std::time::Duration::from_millis(OPEN_RETRY_DELAY_MS));
        }
    }
    false
}

pub enum Update {
    Publish(Value),
    Ignore,
    Busy,
}

/// Handles one WM_CLIPBOARDUPDATE.
pub fn on_update(owner: HWND, formats: &Formats) -> Update {
    let seq = sequence();
    // Cheap checks that need no OpenClipboard.
    if has_format(formats.exclude_monitor) || has_format(formats.viewer_ignore) {
        return Update::Publish(excluded_value(seq));
    }

    if !open_with_retry(owner) {
        return Update::Busy;
    }
    let result = unsafe {
        let mut excluded = false;
        if has_format(formats.can_include_history) {
            if let Ok(handle) = GetClipboardData(formats.can_include_history) {
                excluded = read_global_dword(HGLOBAL(handle.0)) == Some(0);
            }
        }
        if excluded {
            Update::Publish(excluded_value(seq))
        } else if has_format(CF_UNICODETEXT) {
            match GetClipboardData(CF_UNICODETEXT) {
                Ok(handle) => match read_global_utf16(HGLOBAL(handle.0)).and_then(|t| text_value(&t, seq)) {
                    Some(v) => Update::Publish(v),
                    None => Update::Ignore,
                },
                Err(_) => Update::Ignore,
            }
        } else {
            Update::Ignore
        }
    };
    unsafe {
        let _ = CloseClipboard();
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whitespace_text_is_ignored() {
        assert!(text_value("", 1).is_none());
        assert!(text_value(" \r\n\t", 1).is_none());
        let v = text_value(" hi ", 9).unwrap();
        assert_eq!(v["text"], " hi ");
        assert_eq!(v["sequence"], 9);
        assert_eq!(v["transport"], TRANSPORT);
    }

    #[test]
    fn excluded_shape_has_no_text() {
        let v = excluded_value(4);
        assert_eq!(v["excluded"], true);
        assert_eq!(v["sequence"], 4);
        assert!(v.get("text").is_none());
    }
}
