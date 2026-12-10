//! `process` topic: is NetEase Cloud Music (`cloudmusic.exe`) running, and
//! where is its executable. Replaces `tasklist.exe` and the registry lookup
//! in `src/main/netease/process-webcmd.js`.

use serde_json::{json, Value};
use windows::core::PWSTR;
use windows::Win32::Foundation::CloseHandle;
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};

use crate::hub::from_wide;

pub const TARGET_EXE: &str = "cloudmusic.exe";

pub fn is_target(exe_name: &str) -> bool {
    exe_name.eq_ignore_ascii_case(TARGET_EXE)
}

pub fn value(found: bool, exe_path: &str) -> Value {
    json!({ "cloudmusic": found, "exePath": exe_path })
}

fn image_path(pid: u32) -> Option<String> {
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let mut buf = [0u16; 1024];
    let mut len = buf.len() as u32;
    let ok =
        unsafe { QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len) }.is_ok();
    unsafe {
        let _ = CloseHandle(handle);
    }
    ok.then(|| String::from_utf16_lossy(&buf[..len as usize]))
}

/// Returns `(running, exePath)`. cloudmusic.exe runs as several CEF processes;
/// the first one whose image path can be read wins.
pub fn find_cloudmusic() -> Result<(bool, String), String> {
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }
        .map_err(|e| format!("CreateToolhelp32Snapshot failed: {e}"))?;
    let mut entry = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
    let mut found = false;
    let mut path = String::new();

    let mut ok = unsafe { Process32FirstW(snapshot, &mut entry) }.is_ok();
    while ok {
        if is_target(&from_wide(&entry.szExeFile)) {
            found = true;
            if let Some(p) = image_path(entry.th32ProcessID) {
                path = p;
                break;
            }
        }
        ok = unsafe { Process32NextW(snapshot, &mut entry) }.is_ok();
    }
    unsafe {
        let _ = CloseHandle(snapshot);
    }
    Ok((found, path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_case_insensitively() {
        assert!(is_target("cloudmusic.exe"));
        assert!(is_target("CloudMusic.EXE"));
        assert!(!is_target("cloudmusic.exe.bak"));
        assert!(!is_target("cloudmusic_reporter.exe"));
    }

    #[test]
    fn value_shape() {
        assert_eq!(value(false, ""), json!({"cloudmusic": false, "exePath": ""}));
    }
}
