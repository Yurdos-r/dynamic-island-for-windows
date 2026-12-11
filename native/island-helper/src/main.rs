//! island-helper: one event-driven native sidecar for Dynamic Island for
//! Windows. Speaks JSON Lines over stdio; see README.md for the protocol.
//!
//! Threads:
//! - main: Win32 message loop (clipboard listener, WinEvent hooks, timers);
//! - stdout: the single writer, fed by an mpsc channel;
//! - stdin: command reader; EOF exits the process;
//! - media: owns the SMTC (WinRT) objects;
//! - agents: polls the AI coding agents' logs/databases while subscribed;
//! - privacy: MTA thread; waits on RegNotifyChangeKeyValue and on the
//!   microphone (WASAPI) / camera (MF sensor activity) callbacks' signal.
//!
//! Built for the Windows GUI subsystem so Windows does not attach a console
//! host (conhost.exe, ~8 MB) to it. The app passes stdio as pipes, which work
//! the same; run from a terminal, it prints nothing.
#![cfg_attr(not(test), windows_subsystem = "windows")]

mod agents;
mod clipboard;
mod disk;
mod gpu;
mod hub;
mod media;
mod msgloop;
mod privacy;
mod privacy_camera;
mod privacy_mic;
mod process;
mod protocol;
mod taskbar;

use std::io::BufRead;

use serde_json::{json, Value};

use hub::{hub, Topic};
use protocol::{parse_command, result_line, Command};

fn main() {
    hub::init();
    hub().send_line(protocol::hello_line());
    privacy::start();
    media::start();
    msgloop::run(|| {
        std::thread::Builder::new().name("stdin".into()).spawn(stdin_reader).expect("spawn stdin reader");
    });
}

fn stdin_reader() {
    let stdin = std::io::stdin();
    let mut reader = stdin.lock();
    let mut buf = Vec::with_capacity(512);
    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            // EOF or a broken pipe: the parent is gone, so are we.
            Ok(0) | Err(_) => std::process::exit(0),
            Ok(_) => {
                let line = String::from_utf8_lossy(&buf);
                let line = line.trim().trim_start_matches('\u{feff}');
                if !line.is_empty() {
                    handle_line(line);
                }
            }
        }
    }
}

fn split_topics(names: &[String]) -> (Vec<Topic>, Vec<String>) {
    let mut known = Vec::new();
    let mut unknown = Vec::new();
    for name in names {
        match Topic::from_name(name) {
            Some(t) if !known.contains(&t) => known.push(t),
            Some(_) => {}
            None => unknown.push(name.clone()),
        }
    }
    (known, unknown)
}

fn subscription_result(id: &Value, unknown: Vec<String>) -> String {
    if unknown.is_empty() {
        result_line(id, true, &[])
    } else {
        result_line(id, true, &[("unknownTopics", json!(unknown))])
    }
}

/// Tells each topic's owner thread that its subscription changed.
fn dispatch_subscriptions(topics: &[Topic], subscribed: bool) {
    let mut loop_topics = false;
    for topic in topics {
        match topic {
            Topic::Media => {
                if subscribed {
                    media::send(media::MediaEvent::Subscribe);
                }
            }
            Topic::Privacy => privacy::notify_subscription_changed(),
            Topic::Agents => agents::notify_subscription_changed(),
            _ => loop_topics = true,
        }
    }
    if loop_topics {
        msgloop::post(msgloop::WM_APP_SUBS);
    }
}

fn handle_line(line: &str) {
    let command = match parse_command(line) {
        Ok(c) => c,
        Err(e) => {
            hub().warn("protocol", e);
            return;
        }
    };
    match command {
        Command::Subscribe { id, topics } => {
            let (known, unknown) = split_topics(&topics);
            for t in &known {
                hub().set_subscribed(*t, true);
            }
            hub().send_line(subscription_result(&id, unknown));
            dispatch_subscriptions(&known, true);
        }
        Command::Unsubscribe { id, topics } => {
            let (known, unknown) = split_topics(&topics);
            for t in &known {
                hub().set_subscribed(*t, false);
            }
            hub().send_line(subscription_result(&id, unknown));
            dispatch_subscriptions(&known, false);
        }
        Command::MediaControl { id, action, position } => {
            if action.is_empty() {
                hub().send_line(result_line(&id, false, &[("error", json!("missing action"))]));
            } else {
                media::send(media::MediaEvent::Control { id, action, position });
            }
        }
        Command::MediaKey { id, action } => {
            // SendInput holds the key for ~36 ms; keep the command reader free.
            std::thread::spawn(move || {
                let line = media::media_key_line(&id, &action).unwrap_or_else(|| {
                    result_line(&id, false, &[("action", json!(action)), ("error", json!("unsupported media key"))])
                });
                hub().send_line(line);
            });
        }
        Command::AgentsConfigure { id, fields } => agents::configure(id, agents::AgentsConfig::from_command(&fields)),
        Command::Ping { id } => hub().send_line(result_line(&id, true, &[("pong", json!(true))])),
        Command::Unknown { id, cmd } => {
            let error = if cmd.is_empty() { "missing cmd".to_string() } else { format!("unknown command: {cmd}") };
            hub().send_line(result_line(&id, false, &[("error", json!(error))]));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_topics_dedupes_and_reports_unknown() {
        let names = vec!["media".to_string(), "bogus".to_string(), "media".to_string(), "gpu".to_string()];
        let (known, unknown) = split_topics(&names);
        assert_eq!(known, vec![Topic::Media, Topic::Gpu]);
        assert_eq!(unknown, vec!["bogus".to_string()]);
    }

    #[test]
    fn topic_names_round_trip() {
        for t in hub::ALL_TOPICS {
            assert_eq!(Topic::from_name(t.name()), Some(t));
        }
        assert_eq!(Topic::from_name("Media"), None, "topic names are case-sensitive");
    }
}
