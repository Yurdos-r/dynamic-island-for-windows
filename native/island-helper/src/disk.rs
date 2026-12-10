//! `disk` topic: fixed drives with raw byte sizes, like `Get-DiskItems` in
//! `src/main/native-system-helper.ps1` (Win32_LogicalDisk DriveType=3).

use serde_json::{json, Value};
use windows::core::PCWSTR;
use windows::Win32::Storage::FileSystem::{
    GetDiskFreeSpaceExW, GetDriveTypeW, GetLogicalDrives, GetVolumeInformationW,
};

use crate::hub::{from_wide, wide};

const DRIVE_FIXED: u32 = 3;

pub fn read_disks() -> Value {
    let mask = unsafe { GetLogicalDrives() };
    let mut disks = Vec::new();
    for bit in 0..26u32 {
        if mask & (1 << bit) == 0 {
            continue;
        }
        let letter = char::from(b'A' + bit as u8);
        let root = wide(&format!("{letter}:\\"));
        let root_ptr = PCWSTR(root.as_ptr());
        if unsafe { GetDriveTypeW(root_ptr) } != DRIVE_FIXED {
            continue;
        }

        let mut total = 0u64;
        let mut total_free = 0u64;
        let (size, free) =
            if unsafe { GetDiskFreeSpaceExW(root_ptr, None, Some(&mut total), Some(&mut total_free)) }.is_ok() {
                (total, total_free)
            } else {
                (0, 0)
            };

        let mut label = [0u16; 261];
        let label = if unsafe { GetVolumeInformationW(root_ptr, Some(&mut label), None, None, None, None) }.is_ok() {
            from_wide(&label)
        } else {
            String::new()
        };

        disks.push(json!({
            "name": format!("{letter}:"),
            "label": label,
            "size": size,
            "free": free,
        }));
    }
    json!({ "disks": disks })
}
