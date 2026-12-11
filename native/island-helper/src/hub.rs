//! Process-wide shared state: the stdout channel, topic subscriptions and the
//! per-topic "last emitted" values used for change detection.

use std::io::Write;
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Mutex, OnceLock};

use serde_json::Value;

use crate::protocol::{dedupe_key, log_line, topic_line, TOPICS};

pub const TOPIC_COUNT: usize = TOPICS.len();

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Topic {
    Media = 0,
    Clipboard = 1,
    Privacy = 2,
    Taskbar = 3,
    Gpu = 4,
    Disk = 5,
    Keyboard = 6,
    Process = 7,
    Agents = 8,
}

pub const ALL_TOPICS: [Topic; TOPIC_COUNT] = [
    Topic::Media,
    Topic::Clipboard,
    Topic::Privacy,
    Topic::Taskbar,
    Topic::Gpu,
    Topic::Disk,
    Topic::Keyboard,
    Topic::Process,
    Topic::Agents,
];

impl Topic {
    pub fn name(self) -> &'static str {
        TOPICS[self as usize]
    }

    pub fn from_name(name: &str) -> Option<Topic> {
        ALL_TOPICS.iter().copied().find(|t| t.name() == name)
    }
}

pub struct Hub {
    tx: Sender<String>,
    subscribed: [AtomicBool; TOPIC_COUNT],
    /// Set on every subscribe; the topic's owner clears it and force-emits its
    /// current state.
    initial: [AtomicBool; TOPIC_COUNT],
    last: Mutex<[Option<String>; TOPIC_COUNT]>,
    /// The message-loop thread's message-only window (as isize, HWND is !Send).
    loop_hwnd: AtomicIsize,
}

static HUB: OnceLock<Hub> = OnceLock::new();

pub fn hub() -> &'static Hub {
    HUB.get().expect("hub not initialized")
}

/// Creates the hub and the stdout writer thread. Every output line goes through
/// this one thread so lines never interleave.
pub fn init() {
    let (tx, rx) = channel::<String>();
    let hub = Hub {
        tx,
        subscribed: [const { AtomicBool::new(false) }; TOPIC_COUNT],
        initial: [const { AtomicBool::new(false) }; TOPIC_COUNT],
        last: Mutex::new(Default::default()),
        loop_hwnd: AtomicIsize::new(0),
    };
    if HUB.set(hub).is_err() {
        return;
    }

    std::thread::Builder::new()
        .name("stdout".into())
        .spawn(move || {
            let stdout = std::io::stdout();
            for line in rx {
                let mut out = stdout.lock();
                let written =
                    out.write_all(line.as_bytes()).and_then(|_| out.write_all(b"\n")).and_then(|_| out.flush());
                if written.is_err() {
                    // The parent closed our stdout: nobody is listening any more.
                    std::process::exit(0);
                }
            }
        })
        .expect("spawn stdout writer");
}

impl Hub {
    pub fn send_line(&self, line: String) {
        let _ = self.tx.send(line);
    }

    pub fn log(&self, level: &str, topic: &str, error: &str) {
        self.send_line(log_line(level, topic, error));
    }

    pub fn warn(&self, topic: &str, error: impl std::fmt::Display) {
        self.log("warn", topic, &error.to_string());
    }

    pub fn is_subscribed(&self, topic: Topic) -> bool {
        self.subscribed[topic as usize].load(Ordering::SeqCst)
    }

    pub fn set_subscribed(&self, topic: Topic, on: bool) {
        self.subscribed[topic as usize].store(on, Ordering::SeqCst);
        if on {
            self.initial[topic as usize].store(true, Ordering::SeqCst);
        } else {
            self.initial[topic as usize].store(false, Ordering::SeqCst);
            if let Ok(mut last) = self.last.lock() {
                last[topic as usize] = None;
            }
        }
    }

    /// True once per subscribe: the caller must force-emit the current state.
    pub fn take_initial(&self, topic: Topic) -> bool {
        self.initial[topic as usize].swap(false, Ordering::SeqCst)
    }

    /// Emits `{"t":topic,"v":value}` when the topic is subscribed and the value
    /// (ignoring `updatedAt`) differs from the last one, or always when `force`.
    pub fn publish(&self, topic: Topic, value: Value, force: bool) -> bool {
        if !self.is_subscribed(topic) {
            return false;
        }
        let key = dedupe_key(&value);
        if let Ok(mut last) = self.last.lock() {
            let slot = &mut last[topic as usize];
            if !force && slot.as_deref() == Some(key.as_str()) {
                return false;
            }
            *slot = Some(key);
        }
        self.send_line(topic_line(topic.name(), &value));
        true
    }

    pub fn set_loop_hwnd(&self, hwnd: isize) {
        self.loop_hwnd.store(hwnd, Ordering::SeqCst);
    }

    pub fn loop_hwnd(&self) -> isize {
        self.loop_hwnd.load(Ordering::SeqCst)
    }
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Current time as a Windows FILETIME (100 ns ticks since 1601-01-01 UTC), the
/// same clock as `[DateTime]::UtcNow.ToFileTimeUtc()`.
pub fn filetime_now() -> i64 {
    const UNIX_EPOCH_AS_FILETIME: i64 = 116_444_736_000_000_000;
    let since_unix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| (d.as_nanos() / 100) as i64)
        .unwrap_or(0);
    UNIX_EPOCH_AS_FILETIME + since_unix
}

pub fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

pub fn from_wide(buf: &[u16]) -> String {
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..len])
}
