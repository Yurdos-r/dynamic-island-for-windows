//! The Win32 message-loop thread (the process main thread). It owns:
//! - a message-only window: clipboard listener, timers, app messages;
//! - a hidden top-level window that only receives the `TaskbarCreated`
//!   broadcast (message-only windows never get broadcasts);
//! - the out-of-context WinEvent hooks for the taskbar topic.
//!
//! All state lives in `Cell`s of a thread-local: win event callbacks and sent
//! messages can re-enter the window procedure while we are inside a Win32
//! call (e.g. GetClipboardData waiting on delayed rendering), so nothing here
//! may hold a `RefCell` borrow across a call that can dispatch messages.

use std::cell::{Cell, RefCell};

use serde_json::json;
use windows::core::w;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::DataExchange::{AddClipboardFormatListener, RemoveClipboardFormatListener};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetKeyState, VK_CAPITAL, VK_NUMLOCK};
use windows::Win32::UI::WindowsAndMessaging::{
    ChangeWindowMessageFilterEx, CreateWindowExW, DefWindowProcW, DispatchMessageW, GetForegroundWindow, GetMessageW,
    GetWindowThreadProcessId, IsChild, KillTimer, PostMessageW, RegisterClassW, RegisterWindowMessageW, SetTimer,
    TranslateMessage, CHILDID_SELF, EVENT_OBJECT_LOCATIONCHANGE, EVENT_SYSTEM_FOREGROUND, HWND_MESSAGE, MSG,
    MSGFLT_ALLOW, OBJID_WINDOW, WINDOW_EX_STYLE, WINDOW_STYLE, WINEVENT_OUTOFCONTEXT, WINEVENT_SKIPOWNPROCESS, WM_APP,
    WM_CLIPBOARDUPDATE, WM_TIMER, WNDCLASSW, WS_EX_TOOLWINDOW, WS_POPUP,
};

use crate::clipboard::{self, Formats, Update};
use crate::gpu::GpuQuery;
use crate::hub::{hub, Topic};
use crate::{disk, process, taskbar};

/// Subscriptions changed: reconcile timers/hooks/listeners and emit initial state.
pub const WM_APP_SUBS: u32 = WM_APP + 1;
/// Re-check the `process` topic now (posted when the media sourceApp changes).
pub const WM_APP_PROCESS_CHECK: u32 = WM_APP + 2;

const T_KEYBOARD: usize = 1;
const T_TASKBAR_SAFETY: usize = 2;
const T_TASKBAR_DEBOUNCE: usize = 3;
const T_GPU: usize = 4;
const T_GPU_FIRST: usize = 5;
const T_DISK: usize = 6;
const T_PROCESS: usize = 7;
const T_CLIPBOARD_RETRY: usize = 8;
const T_CLIPBOARD_READ: usize = 9;

const KEYBOARD_MS: u32 = 150;
const TASKBAR_SAFETY_MS: u32 = 2000;
const TASKBAR_DEBOUNCE_MS: u32 = 50;
const GPU_MS: u32 = 1500;
const GPU_FIRST_MS: u32 = 250;
const DISK_MS: u32 = 5000;
const PROCESS_MS: u32 = 5000;
const CLIPBOARD_RETRY_MS: u32 = 150;
/// Read a little after WM_CLIPBOARDUPDATE: an OLE writer (OleSetClipboard +
/// OleFlushClipboard) re-opens the clipboard right after the update, and
/// opening it first makes the writer's flush fail. Also coalesces the
/// empty-then-set double update most writers produce.
const CLIPBOARD_READ_DELAY_MS: u32 = 50;

struct Ctx {
    hwnd: Cell<HWND>,
    own_pid: Cell<u32>,
    taskbar_created: Cell<u32>,

    clip_formats: Cell<Formats>,
    clip_listening: Cell<bool>,
    clip_read_pending: Cell<bool>,
    /// Sequence number of the last emitted clipboard update: one clipboard
    /// change is reported once even if several WM_CLIPBOARDUPDATEs arrive.
    clip_last_sequence: Cell<Option<u32>>,

    tb_active: Cell<bool>,
    tb_pending: Cell<bool>,
    tray: Cell<HWND>,
    rebar: Cell<HWND>,
    explorer_pid: Cell<u32>,
    fg: Cell<HWND>,
    fg_pid: Cell<u32>,
    hook_foreground: Cell<HWINEVENTHOOK>,
    hook_loc_explorer: Cell<HWINEVENTHOOK>,
    hook_loc_fg: Cell<HWINEVENTHOOK>,

    kb_active: Cell<bool>,

    gpu: RefCell<Option<GpuQuery>>,
    gpu_active: Cell<bool>,
    gpu_open_failed: Cell<bool>,

    disk_active: Cell<bool>,
    process_active: Cell<bool>,
}

thread_local! {
    static CTX: Ctx = Ctx {
        hwnd: Cell::new(HWND::default()),
        own_pid: Cell::new(std::process::id()),
        taskbar_created: Cell::new(0),
        clip_formats: Cell::new(Formats::default()),
        clip_listening: Cell::new(false),
        clip_read_pending: Cell::new(false),
        clip_last_sequence: Cell::new(None),
        tb_active: Cell::new(false),
        tb_pending: Cell::new(false),
        tray: Cell::new(HWND::default()),
        rebar: Cell::new(HWND::default()),
        explorer_pid: Cell::new(0),
        fg: Cell::new(HWND::default()),
        fg_pid: Cell::new(0),
        hook_foreground: Cell::new(HWINEVENTHOOK::default()),
        hook_loc_explorer: Cell::new(HWINEVENTHOOK::default()),
        hook_loc_fg: Cell::new(HWINEVENTHOOK::default()),
        kb_active: Cell::new(false),
        gpu: RefCell::new(None),
        gpu_active: Cell::new(false),
        gpu_open_failed: Cell::new(false),
        disk_active: Cell::new(false),
        process_active: Cell::new(false),
    };
}

/// Posts an app message to the loop thread (callable from any thread).
pub fn post(msg: u32) {
    let raw = hub().loop_hwnd();
    if raw == 0 {
        return;
    }
    unsafe {
        let _ = PostMessageW(Some(HWND(raw as *mut _)), msg, WPARAM(0), LPARAM(0));
    }
}

fn set_timer(c: &Ctx, id: usize, ms: u32) {
    unsafe {
        SetTimer(Some(c.hwnd.get()), id, ms, None);
    }
}

fn kill_timer(c: &Ctx, id: usize) {
    unsafe {
        let _ = KillTimer(Some(c.hwnd.get()), id);
    }
}

/// Creates the windows, then calls `on_ready` (which starts the stdin reader)
/// and pumps messages forever.
pub fn run(on_ready: impl FnOnce()) {
    let hinstance = match unsafe { GetModuleHandleW(None) } {
        Ok(h) => h,
        Err(e) => {
            hub().warn("loop", format!("GetModuleHandleW failed: {e}"));
            Default::default()
        }
    };
    let class_name = w!("IslandHelperWindow");
    let class = WNDCLASSW {
        lpfnWndProc: Some(wndproc),
        hInstance: hinstance.into(),
        lpszClassName: class_name,
        ..Default::default()
    };
    unsafe {
        RegisterClassW(&class);
    }

    let hwnd = unsafe {
        CreateWindowExW(
            WINDOW_EX_STYLE(0),
            class_name,
            w!("island-helper"),
            WINDOW_STYLE(0),
            0,
            0,
            0,
            0,
            Some(HWND_MESSAGE),
            None,
            Some(hinstance.into()),
            None,
        )
    };
    let hwnd = match hwnd {
        Ok(h) => h,
        Err(e) => {
            // Without a window there is no clipboard/taskbar/timers, but media
            // and privacy still work, so keep serving stdin.
            hub().warn("loop", format!("CreateWindowExW(HWND_MESSAGE) failed: {e}"));
            on_ready();
            loop {
                std::thread::park();
            }
        }
    };

    let taskbar_created = unsafe { RegisterWindowMessageW(w!("TaskbarCreated")) };
    match unsafe {
        CreateWindowExW(
            WS_EX_TOOLWINDOW,
            class_name,
            w!("island-helper-broadcast"),
            WS_POPUP,
            0,
            0,
            0,
            0,
            None,
            None,
            Some(hinstance.into()),
            None,
        )
    } {
        Ok(broadcast) => unsafe {
            // Lets explorer's broadcast through UIPI if we ever run elevated.
            let _ = ChangeWindowMessageFilterEx(broadcast, taskbar_created, MSGFLT_ALLOW, None);
        },
        Err(e) => hub().warn("taskbar", format!("broadcast window failed: {e}")),
    }

    CTX.with(|c| {
        c.hwnd.set(hwnd);
        c.taskbar_created.set(taskbar_created);
        c.clip_formats.set(Formats::register());
    });
    hub().set_loop_hwnd(hwnd.0 as isize);
    on_ready();

    let mut msg = MSG::default();
    loop {
        let got = unsafe { GetMessageW(&mut msg, None, 0, 0) };
        if got.0 == 0 || got.0 == -1 {
            std::process::exit(0);
        }
        unsafe {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
}

unsafe extern "system" fn wndproc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        WM_CLIPBOARDUPDATE => {
            CTX.with(|c| {
                if c.clip_listening.get() && !c.clip_read_pending.replace(true) {
                    set_timer(c, T_CLIPBOARD_READ, CLIPBOARD_READ_DELAY_MS);
                }
            });
            LRESULT(0)
        }
        WM_TIMER => {
            CTX.with(|c| on_timer(c, wparam.0));
            LRESULT(0)
        }
        WM_APP_SUBS => {
            CTX.with(reconcile);
            LRESULT(0)
        }
        WM_APP_PROCESS_CHECK => {
            CTX.with(|c| {
                if c.process_active.get() {
                    process_emit(false);
                }
            });
            LRESULT(0)
        }
        _ => {
            let taskbar_created = CTX.with(|c| c.taskbar_created.get());
            if taskbar_created != 0 && msg == taskbar_created {
                CTX.with(on_taskbar_created);
                return LRESULT(0);
            }
            DefWindowProcW(hwnd, msg, wparam, lparam)
        }
    }
}

fn on_timer(c: &Ctx, id: usize) {
    match id {
        T_KEYBOARD => keyboard_emit(false),
        T_TASKBAR_DEBOUNCE => {
            kill_timer(c, T_TASKBAR_DEBOUNCE);
            c.tb_pending.set(false);
            if c.tb_active.get() {
                taskbar_emit(c, false);
            }
        }
        T_TASKBAR_SAFETY => {
            if c.tb_active.get() {
                // Covers missed hook events (and a hung/restarted explorer).
                set_foreground(c, unsafe { GetForegroundWindow() });
                taskbar_emit(c, false);
            }
        }
        T_GPU_FIRST => {
            kill_timer(c, T_GPU_FIRST);
            gpu_emit(c);
        }
        T_GPU => gpu_emit(c),
        T_DISK => {
            hub().publish(Topic::Disk, disk::read_disks(), false);
        }
        T_PROCESS => process_emit(false),
        T_CLIPBOARD_READ => {
            kill_timer(c, T_CLIPBOARD_READ);
            c.clip_read_pending.set(false);
            on_clipboard(c, false);
        }
        T_CLIPBOARD_RETRY => {
            kill_timer(c, T_CLIPBOARD_RETRY);
            on_clipboard(c, true);
        }
        _ => {}
    }
}

fn reconcile(c: &Ctx) {
    let h = hub();

    // clipboard
    let on = h.is_subscribed(Topic::Clipboard);
    if on && !c.clip_listening.get() {
        match unsafe { AddClipboardFormatListener(c.hwnd.get()) } {
            Ok(()) => c.clip_listening.set(true),
            Err(e) => h.warn("clipboard", format!("AddClipboardFormatListener failed: {e}")),
        }
    } else if !on && c.clip_listening.get() {
        unsafe {
            let _ = RemoveClipboardFormatListener(c.hwnd.get());
        }
        c.clip_listening.set(false);
        c.clip_read_pending.set(false);
        c.clip_last_sequence.set(None);
        kill_timer(c, T_CLIPBOARD_READ);
        kill_timer(c, T_CLIPBOARD_RETRY);
    }
    if h.take_initial(Topic::Clipboard) {
        h.publish(Topic::Clipboard, clipboard::initial_value(), true);
    }

    // taskbar
    let on = h.is_subscribed(Topic::Taskbar);
    if on && !c.tb_active.get() {
        taskbar_start(c);
    } else if !on && c.tb_active.get() {
        taskbar_stop(c);
    }
    if h.take_initial(Topic::Taskbar) {
        taskbar_emit(c, true);
    }

    // keyboard
    let on = h.is_subscribed(Topic::Keyboard);
    if on && !c.kb_active.get() {
        set_timer(c, T_KEYBOARD, KEYBOARD_MS);
        c.kb_active.set(true);
    } else if !on && c.kb_active.get() {
        kill_timer(c, T_KEYBOARD);
        c.kb_active.set(false);
    }
    if h.take_initial(Topic::Keyboard) {
        keyboard_emit(true);
    }

    // gpu (always emitted, so the first sample doubles as the initial state)
    let on = h.is_subscribed(Topic::Gpu);
    if on && !c.gpu_active.get() {
        c.gpu_active.set(true);
        c.gpu_open_failed.set(false);
        gpu_open(c);
        set_timer(c, T_GPU, GPU_MS);
    } else if !on && c.gpu_active.get() {
        c.gpu_active.set(false);
        kill_timer(c, T_GPU);
        kill_timer(c, T_GPU_FIRST);
        if let Ok(mut slot) = c.gpu.try_borrow_mut() {
            *slot = None;
        }
    }
    if h.take_initial(Topic::Gpu) {
        // Rate counters need two samples a little apart.
        set_timer(c, T_GPU_FIRST, GPU_FIRST_MS);
    }

    // disk
    let on = h.is_subscribed(Topic::Disk);
    if on && !c.disk_active.get() {
        set_timer(c, T_DISK, DISK_MS);
        c.disk_active.set(true);
    } else if !on && c.disk_active.get() {
        kill_timer(c, T_DISK);
        c.disk_active.set(false);
    }
    if h.take_initial(Topic::Disk) {
        h.publish(Topic::Disk, disk::read_disks(), true);
    }

    // process
    let on = h.is_subscribed(Topic::Process);
    if on && !c.process_active.get() {
        set_timer(c, T_PROCESS, PROCESS_MS);
        c.process_active.set(true);
    } else if !on && c.process_active.get() {
        kill_timer(c, T_PROCESS);
        c.process_active.set(false);
    }
    if h.take_initial(Topic::Process) {
        process_emit(true);
    }
}

// ---------------------------------------------------------------- clipboard

fn on_clipboard(c: &Ctx, is_retry: bool) {
    if !c.clip_listening.get() || !hub().is_subscribed(Topic::Clipboard) {
        return;
    }
    if c.clip_last_sequence.get() == Some(clipboard::sequence()) {
        return; // this exact clipboard change was already reported
    }
    match clipboard::on_update(c.hwnd.get(), &c.clip_formats.get()) {
        Update::Publish(value) => {
            let seq = value.get("sequence").and_then(|s| s.as_u64()).map(|s| s as u32);
            c.clip_last_sequence.set(seq);
            hub().publish(Topic::Clipboard, value, true);
        }
        Update::Ignore => {}
        Update::Busy if !is_retry => set_timer(c, T_CLIPBOARD_RETRY, CLIPBOARD_RETRY_MS),
        Update::Busy => hub().warn("clipboard", "OpenClipboard kept failing; update skipped"),
    }
}

// ---------------------------------------------------------------- keyboard

fn keyboard_emit(force: bool) {
    let caps = unsafe { GetKeyState(VK_CAPITAL.0 as i32) } & 1 != 0;
    let num = unsafe { GetKeyState(VK_NUMLOCK.0 as i32) } & 1 != 0;
    hub().publish(Topic::Keyboard, json!({ "capsLock": caps, "numLock": num }), force);
}

// ---------------------------------------------------------------- gpu

fn gpu_open(c: &Ctx) {
    let Ok(mut slot) = c.gpu.try_borrow_mut() else {
        return;
    };
    if slot.is_some() {
        return;
    }
    match GpuQuery::open() {
        Ok(q) => *slot = Some(q),
        Err(e) => {
            if !c.gpu_open_failed.replace(true) {
                hub().warn("gpu", e);
            }
        }
    }
}

fn gpu_emit(c: &Ctx) {
    if !c.gpu_active.get() {
        return;
    }
    gpu_open(c);
    let percent = match c.gpu.try_borrow_mut() {
        Ok(mut slot) => match slot.as_mut() {
            Some(q) => match q.sample() {
                Ok(p) => {
                    q.last_error = None;
                    p
                }
                Err(e) => {
                    if q.last_error.as_deref() != Some(e.as_str()) {
                        hub().warn("gpu", &e);
                        q.last_error = Some(e);
                    }
                    0
                }
            },
            None => 0, // same fallback as Get-GpuPercent
        },
        Err(_) => return,
    };
    hub().publish(Topic::Gpu, json!({ "gpuPercent": percent }), true);
}

// ---------------------------------------------------------------- process

fn process_emit(force: bool) {
    match process::find_cloudmusic() {
        Ok((found, path)) => {
            hub().publish(Topic::Process, process::value(found, &path), force);
        }
        Err(e) => hub().warn("process", e),
    }
}

// ---------------------------------------------------------------- taskbar

fn window_pid(hwnd: HWND) -> u32 {
    if hwnd.is_invalid() {
        return 0;
    }
    let mut pid = 0u32;
    unsafe {
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
    }
    pid
}

fn hook(event: u32, pid: u32) -> HWINEVENTHOOK {
    let h = unsafe {
        SetWinEventHook(
            event,
            event,
            None,
            Some(win_event_proc),
            pid,
            0,
            WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
        )
    };
    if h.is_invalid() {
        hub().warn("taskbar", format!("SetWinEventHook(0x{event:04X}, pid {pid}) failed"));
    }
    h
}

fn unhook(cell: &Cell<HWINEVENTHOOK>) {
    let h = cell.replace(HWINEVENTHOOK::default());
    if !h.is_invalid() {
        unsafe {
            let _ = UnhookWinEvent(h);
        }
    }
}

/// Location-change hooks are filtered by process at the OS level: one for
/// explorer (the tray and its children), one for the foreground process.
/// Events from every other process are never delivered to us at all.
fn track_tray(c: &Ctx, tray: HWND) {
    if tray == c.tray.get() && !c.hook_loc_explorer.get().is_invalid() {
        return;
    }
    c.tray.set(tray);
    c.rebar.set(taskbar::find_rebar(tray));
    let pid = window_pid(tray);
    if pid != c.explorer_pid.get() || c.hook_loc_explorer.get().is_invalid() {
        unhook(&c.hook_loc_explorer);
        c.explorer_pid.set(pid);
        if pid != 0 {
            c.hook_loc_explorer.set(hook(EVENT_OBJECT_LOCATIONCHANGE, pid));
        }
        // The foreground hook is skipped when fg is explorer; re-evaluate.
        let fg = c.fg.get();
        c.fg_pid.set(0);
        set_foreground(c, fg);
    }
}

fn set_foreground(c: &Ctx, fg: HWND) {
    c.fg.set(fg);
    let pid = window_pid(fg);
    if pid == c.fg_pid.get() {
        return;
    }
    unhook(&c.hook_loc_fg);
    c.fg_pid.set(pid);
    if pid != 0 && pid != c.explorer_pid.get() && pid != c.own_pid.get() {
        c.hook_loc_fg.set(hook(EVENT_OBJECT_LOCATIONCHANGE, pid));
    }
}

fn taskbar_start(c: &Ctx) {
    c.tb_active.set(true);
    c.hook_foreground.set(hook(EVENT_SYSTEM_FOREGROUND, 0));
    c.fg_pid.set(0);
    set_foreground(c, unsafe { GetForegroundWindow() });
    track_tray(c, taskbar::find_tray());
    set_timer(c, T_TASKBAR_SAFETY, TASKBAR_SAFETY_MS);
}

fn taskbar_stop(c: &Ctx) {
    c.tb_active.set(false);
    unhook(&c.hook_foreground);
    unhook(&c.hook_loc_explorer);
    unhook(&c.hook_loc_fg);
    kill_timer(c, T_TASKBAR_SAFETY);
    kill_timer(c, T_TASKBAR_DEBOUNCE);
    c.tb_pending.set(false);
    c.tray.set(HWND::default());
    c.rebar.set(HWND::default());
    c.explorer_pid.set(0);
    c.fg.set(HWND::default());
    c.fg_pid.set(0);
}

fn schedule_taskbar(c: &Ctx) {
    if !c.tb_pending.replace(true) {
        set_timer(c, T_TASKBAR_DEBOUNCE, TASKBAR_DEBOUNCE_MS);
    }
}

fn taskbar_emit(c: &Ctx, force: bool) {
    let probe = taskbar::probe();
    if c.tb_active.get() {
        track_tray(c, probe.tray);
        c.rebar.set(probe.rebar);
    }
    hub().publish(Topic::Taskbar, probe.value, force);
}

fn on_taskbar_created(c: &Ctx) {
    if !c.tb_active.get() {
        return;
    }
    // Explorer restarted: drop the stale tray and hooks, find the new ones.
    c.tray.set(HWND::default());
    unhook(&c.hook_loc_explorer);
    track_tray(c, taskbar::find_tray());
    schedule_taskbar(c);
}

unsafe extern "system" fn win_event_proc(
    _hook: HWINEVENTHOOK,
    event: u32,
    hwnd: HWND,
    id_object: i32,
    id_child: i32,
    _thread: u32,
    _time: u32,
) {
    CTX.with(|c| {
        if !c.tb_active.get() {
            return;
        }
        if event == EVENT_SYSTEM_FOREGROUND {
            set_foreground(c, hwnd);
            schedule_taskbar(c);
            return;
        }
        // EVENT_OBJECT_LOCATIONCHANGE: only whole windows we care about.
        if id_object != OBJID_WINDOW.0 || id_child != CHILDID_SELF as i32 || hwnd.is_invalid() {
            return;
        }
        let tray = c.tray.get();
        if hwnd == tray
            || hwnd == c.rebar.get()
            || hwnd == c.fg.get()
            || (!tray.is_invalid() && unsafe { IsChild(tray, hwnd) }.as_bool())
        {
            schedule_taskbar(c);
        }
    });
}
