//! `taskbar` topic: the ReBarWindow32 rect inside Shell_TrayWnd plus a
//! visibility flag, ported from `src/main/native-taskbar-helper.ps1`. The
//! message-loop module drives it from WinEvent hooks; this file holds the probe
//! and the pure hidden decision.

use serde_json::{json, Value};
use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST};
use windows::Win32::UI::WindowsAndMessaging::{FindWindowExW, GetClassNameW, GetForegroundWindow, GetWindowRect};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Rect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl From<RECT> for Rect {
    fn from(r: RECT) -> Self {
        Rect { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
    }
}

/// The foreground window as `Get-TaskbarHidden` sees it.
#[derive(Clone, Debug)]
pub struct Foreground {
    pub rect: Rect,
    /// `MonitorFromWindow(fg) == MonitorFromWindow(tray)`.
    pub same_monitor: bool,
    /// Its class is one of the shell's own (desktop, taskbar, Start...).
    pub shell_class: bool,
}

/// Foreground classes that are the shell itself; a fullscreen one of these is
/// the desktop, not an app covering the taskbar.
pub const SHELL_CLASSES: [&str; 5] =
    ["Progman", "WorkerW", "Shell_TrayWnd", "Shell_SecondaryTrayWnd", "Windows.UI.Core.CoreWindow"];

/// PowerShell's `-notcontains` is case-insensitive.
pub fn is_shell_class(class: &str) -> bool {
    SHELL_CLASSES.iter().any(|c| c.eq_ignore_ascii_case(class))
}

/// `Get-TaskbarHidden`: (a) an auto-hide bar has retracted to/below the
/// monitor's bottom edge, or (b) a non-shell foreground window covers the
/// taskbar's whole monitor. A maximized window stops at the work area and does
/// not count.
pub fn taskbar_hidden(tray: Rect, monitor: Rect, fg: Option<&Foreground>) -> bool {
    if tray.top >= monitor.bottom - 2 {
        return true;
    }
    if let Some(fg) = fg {
        if !fg.shell_class && fg.same_monitor {
            let covers_width = fg.rect.left <= monitor.left + 2 && fg.rect.right >= monitor.right - 2;
            let covers_height = fg.rect.top <= monitor.top + 2 && fg.rect.bottom >= monitor.bottom - 2;
            if covers_width && covers_height {
                return true;
            }
        }
    }
    false
}

/// Topic value: the rebar rect + visibility, or `available:false` when there
/// is no rect (explorer restarting); visibility then defaults to visible.
pub fn snapshot_value(rebar: Option<Rect>, visible: bool) -> Value {
    match rebar {
        Some(r) => json!({
            "left": r.left,
            "right": r.right,
            "top": r.top,
            "bottom": r.bottom,
            "width": r.right - r.left,
            "visible": visible,
        }),
        None => json!({ "available": false, "visible": visible }),
    }
}

pub fn find_tray() -> HWND {
    unsafe { FindWindowExW(None, None, w!("Shell_TrayWnd"), PCWSTR::null()) }.unwrap_or_default()
}

pub fn find_rebar(tray: HWND) -> HWND {
    if tray.is_invalid() {
        return HWND::default();
    }
    unsafe { FindWindowExW(Some(tray), None, w!("ReBarWindow32"), PCWSTR::null()) }.unwrap_or_default()
}

fn window_rect(hwnd: HWND) -> Option<Rect> {
    if hwnd.is_invalid() {
        return None;
    }
    let mut r = RECT::default();
    unsafe { GetWindowRect(hwnd, &mut r) }.ok().map(|_| Rect::from(r))
}

pub fn class_name(hwnd: HWND) -> String {
    let mut buf = [0u16; 256];
    let len = unsafe { GetClassNameW(hwnd, &mut buf) };
    String::from_utf16_lossy(&buf[..len.max(0) as usize])
}

fn is_hidden(tray: HWND) -> bool {
    let Some(tray_rect) = window_rect(tray) else {
        return false;
    };
    let monitor = unsafe { MonitorFromWindow(tray, MONITOR_DEFAULTTONEAREST) };
    let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
    if !unsafe { GetMonitorInfoW(monitor, &mut info) }.as_bool() {
        return false;
    }
    let monitor_rect = Rect::from(info.rcMonitor);

    let fg = unsafe { GetForegroundWindow() };
    let foreground = if !fg.is_invalid() && fg != tray {
        window_rect(fg).map(|rect| Foreground {
            rect,
            same_monitor: unsafe { MonitorFromWindow(fg, MONITOR_DEFAULTTONEAREST) } == monitor,
            shell_class: is_shell_class(&class_name(fg)),
        })
    } else {
        None
    };
    taskbar_hidden(tray_rect, monitor_rect, foreground.as_ref())
}

/// Re-finds the tray and rebar every time (cheap), like the PowerShell loop.
pub struct Probe {
    pub tray: HWND,
    pub rebar: HWND,
    pub value: Value,
}

pub fn probe() -> Probe {
    let tray = find_tray();
    let rebar = find_rebar(tray);
    let visible = !is_hidden(tray);
    let value = snapshot_value(window_rect(rebar), visible);
    Probe { tray, rebar, value }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MON: Rect = Rect { left: 0, top: 0, right: 2560, bottom: 1440 };
    const TRAY: Rect = Rect { left: 0, top: 1392, right: 2560, bottom: 1440 };

    fn fg(rect: Rect, same_monitor: bool, shell_class: bool) -> Foreground {
        Foreground { rect, same_monitor, shell_class }
    }

    #[test]
    fn visible_with_no_foreground() {
        assert!(!taskbar_hidden(TRAY, MON, None));
    }

    #[test]
    fn auto_hide_retracted_is_hidden() {
        let retracted = Rect { top: 1438, bottom: 1486, ..TRAY };
        assert!(taskbar_hidden(retracted, MON, None));
        let peeking = Rect { top: 1437, ..TRAY };
        assert!(!taskbar_hidden(peeking, MON, None));
    }

    #[test]
    fn fullscreen_app_on_same_monitor_hides() {
        let full = fg(MON, true, false);
        assert!(taskbar_hidden(TRAY, MON, Some(&full)));
        // Borderless windows a couple of pixels off still count.
        let near = fg(Rect { left: 2, top: 2, right: 2558, bottom: 1438 }, true, false);
        assert!(taskbar_hidden(TRAY, MON, Some(&near)));
    }

    #[test]
    fn maximized_window_stops_at_work_area_and_stays_visible() {
        let maximized = fg(Rect { left: -8, top: -8, right: 2568, bottom: 1400 }, true, false);
        assert!(!taskbar_hidden(TRAY, MON, Some(&maximized)));
    }

    #[test]
    fn fullscreen_on_other_monitor_or_shell_window_keeps_visible() {
        assert!(!taskbar_hidden(TRAY, MON, Some(&fg(MON, false, false))));
        assert!(!taskbar_hidden(TRAY, MON, Some(&fg(MON, true, true))));
    }

    #[test]
    fn shell_class_match_is_case_insensitive() {
        assert!(is_shell_class("WorkerW"));
        assert!(is_shell_class("progman"));
        assert!(is_shell_class("Windows.UI.Core.CoreWindow"));
        assert!(!is_shell_class("Chrome_WidgetWin_1"));
    }

    #[test]
    fn snapshot_shapes() {
        let v = snapshot_value(Some(Rect { left: 100, top: 1392, right: 900, bottom: 1440 }), true);
        assert_eq!(v, json!({"left":100,"right":900,"top":1392,"bottom":1440,"width":800,"visible":true}));
        assert_eq!(snapshot_value(None, false), json!({"available": false, "visible": false}));
    }
}
