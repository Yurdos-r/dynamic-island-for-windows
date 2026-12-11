//! Local HTTP webhook (`127.0.0.1:47890` by default).
//!
//! * `POST /api/event` — push an agent event. Accepts either the generic shape
//!   `{ "agent": "claude", "sessionId": "...", "event": "start|tool|waiting|done|error", ... }`
//!   or a raw Claude Code hook payload (`hook_event_name`, `session_id`, `tool_name`, ...).
//! * `GET /api/health` — liveness probe.
//!
//! Only loopback is bound, and requests carrying an `Origin` header (i.e. from
//! a web page) are rejected so websites cannot inject fake agents.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;

use crate::agents::model::{truncate_chars, AgentKind, AgentSession, AgentStatus};
use crate::agents::sources::{describe_tool, DONE_TTL_MS, STALE_TOOL_MS};
use crate::agents::timeutil::now_ms;

const MAX_BODY: usize = 256 * 1024;
/// At most this many pushed sessions are kept; the least recently updated
/// one makes room for a new one. Keeps memory and the UI bounded no matter
/// how many distinct session ids a client sends.
pub const MAX_SESSIONS: usize = 64;
/// Longest accepted session id, and caps for the free-text fields.
pub const MAX_ID_CHARS: usize = 128;
const MAX_CWD_CHARS: usize = 1024;
const MAX_MODEL_CHARS: usize = 64;
const MAX_ACTION_CHARS: usize = 80;

#[derive(Clone, Default)]
pub struct WebhookStore {
    inner: Arc<Mutex<HashMap<String, AgentSession>>>,
}

impl WebhookStore {
    /// Applies one event; returns the resulting session id.
    pub fn apply(&self, v: &Value, now: i64) -> Result<String, String> {
        let ev = parse_event(v)?;
        let mut map = self.inner.lock().unwrap();
        let id = format!("{}:{}", ev.kind.as_str(), ev.session_id);
        // Bookkeeping events (SessionStart, SubagentStop, ...) for a session
        // we don't track must not conjure up a "running" agent.
        if matches!(ev.status, EventStatus::Ignore | EventStatus::End) && !map.contains_key(&id) {
            return Ok(id);
        }
        if !map.contains_key(&id) && map.len() >= MAX_SESSIONS {
            // Evict finished sessions first, then the stalest.
            let victim = map.iter().min_by_key(|(_, s)| (s.status.is_active(), s.updated_at)).map(|(k, _)| k.clone());
            if let Some(k) = victim {
                map.remove(&k);
            }
        }
        let entry = map.entry(id.clone()).or_insert_with(|| {
            let mut s = AgentSession::new(ev.kind, &ev.session_id, "webhook");
            s.started_at = now;
            s
        });
        entry.updated_at = now;
        if let Some(t) = ev.title.filter(|t| !t.is_empty()) {
            entry.title = truncate_chars(&t, 48);
        }
        if ev.cwd.is_some() {
            entry.cwd = ev.cwd;
        }
        if ev.model.is_some() {
            entry.model = ev.model;
        }
        match ev.status {
            EventStatus::Start => {
                entry.status = AgentStatus::Running;
                entry.started_at = now;
                entry.finished_at = None;
                entry.action = ev.action.unwrap_or_else(|| "Thinking".into());
            }
            EventStatus::Progress => {
                if !entry.status.is_active() {
                    entry.started_at = now;
                    entry.finished_at = None;
                }
                entry.status = AgentStatus::Running;
                if let Some(a) = ev.action {
                    entry.action = a;
                }
            }
            // A finished turn isn't waiting (Claude's idle "waiting for your
            // input" notification arrives after Stop); a new prompt restarts it.
            EventStatus::Waiting if entry.finished_at.is_none() => {
                entry.status = AgentStatus::Waiting;
                entry.action = ev.action.unwrap_or_else(|| "Waiting for you".into());
            }
            EventStatus::Waiting => {}
            EventStatus::Done | EventStatus::Error => {
                entry.status = if ev.status == EventStatus::Done { AgentStatus::Done } else { AgentStatus::Error };
                entry.finished_at = Some(now);
                entry.action =
                    ev.action.unwrap_or_else(|| if ev.status == EventStatus::Done { "Done" } else { "Error" }.into());
            }
            EventStatus::End => {
                map.remove(&id);
            }
            EventStatus::Ignore => {}
        }
        Ok(id)
    }

    /// Live entries; expired ones are pruned.
    pub fn snapshot(&self, now: i64) -> Vec<AgentSession> {
        let mut map = self.inner.lock().unwrap();
        map.retain(|_, s| match s.finished_at {
            Some(f) => now - f <= DONE_TTL_MS,
            None => now - s.updated_at <= STALE_TOOL_MS,
        });
        map.values().cloned().collect()
    }
}

#[derive(Debug, PartialEq, Clone, Copy)]
enum EventStatus {
    Start,
    Progress,
    Waiting,
    Done,
    Error,
    End,
    Ignore,
}

struct Event {
    kind: AgentKind,
    session_id: String,
    status: EventStatus,
    title: Option<String>,
    action: Option<String>,
    cwd: Option<String>,
    model: Option<String>,
}

fn s(v: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|k| v.get(*k).and_then(Value::as_str)).map(str::to_string).filter(|x| !x.trim().is_empty())
}

fn parse_event(v: &Value) -> Result<Event, String> {
    let session_id = s(v, &["sessionId", "session_id", "id"]).ok_or("missing sessionId")?;
    if session_id.chars().count() > MAX_ID_CHARS {
        return Err("sessionId too long".into());
    }
    let hook = s(v, &["hook_event_name", "hookEventName"]);
    let kind = match s(v, &["agent", "kind", "source"]) {
        Some(a) => AgentKind::parse_loose(&a).ok_or_else(|| format!("unknown agent {a}"))?,
        None if hook.is_some() || v.get("transcript_path").is_some() => AgentKind::Claude,
        None => return Err("missing agent".into()),
    };
    let tool_action = || {
        s(v, &["tool_name", "toolName", "tool"])
            .map(|t| describe_tool(&t, v.get("tool_input").or(v.get("toolInput")).unwrap_or(&Value::Null)))
    };
    let explicit_action = s(v, &["action", "message"]).map(|a| truncate_chars(&a, 80));
    let prompt = s(v, &["prompt"]);

    let event = hook.or_else(|| s(v, &["event", "status", "type"])).unwrap_or_default();
    let (status, action) = match event.as_str() {
        "UserPromptSubmit" => (EventStatus::Start, None),
        "PreToolUse" => (EventStatus::Progress, tool_action()),
        "PostToolUse" | "PostToolUseFailure" => (EventStatus::Progress, Some("Thinking".to_string())),
        "Notification" | "PermissionRequest" => (EventStatus::Waiting, explicit_action.clone()),
        "Stop" => (EventStatus::Done, None),
        "SessionEnd" => (EventStatus::End, None),
        "SessionStart" | "SubagentStop" | "PreCompact" => (EventStatus::Ignore, None),
        e => match e.to_ascii_lowercase().as_str() {
            "start" | "started" | "prompt" => (EventStatus::Start, explicit_action.clone()),
            "running" | "progress" | "tool" | "update" => {
                (EventStatus::Progress, explicit_action.clone().or_else(tool_action))
            }
            "waiting" | "permission" | "input" => (EventStatus::Waiting, explicit_action.clone()),
            "done" | "complete" | "completed" | "stop" | "finished" | "success" => {
                (EventStatus::Done, explicit_action.clone())
            }
            "error" | "failed" | "aborted" | "cancelled" => (EventStatus::Error, explicit_action.clone()),
            "end" | "exit" | "closed" => (EventStatus::End, None),
            other => return Err(format!("unknown event {other:?}")),
        },
    };
    let cap = |x: String, n: usize| x.chars().take(n).collect::<String>();
    Ok(Event {
        kind,
        session_id,
        status,
        title: s(v, &["title", "task"]).or(prompt),
        action: action.map(|a| truncate_chars(&a, MAX_ACTION_CHARS)),
        cwd: s(v, &["cwd"]).map(|c| cap(c, MAX_CWD_CHARS)),
        model: s(v, &["model"]).map(|m| truncate_chars(&m, MAX_MODEL_CHARS)),
    })
}

// ------------------------------------------------------------------ HTTP ----
//
// A deliberately small HTTP/1.1 server instead of upstream's tiny_http: one
// connection at a time, one request per connection (always answered with
// `Connection: close`), 2 s socket timeouts. Hook clients send one tiny POST
// and exit, so this is all they need, and it keeps shutdown deterministic: no
// per-connection threads or keep-alive sockets outlive the server.

const MAX_HEAD: usize = 16 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(2);

/// A running webhook server. Dropping it stops the listener, joins its thread
/// and frees the port.
pub struct WebhookServer {
    addr: SocketAddr,
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl WebhookServer {
    pub fn port(&self) -> Option<u16> {
        Some(self.addr.port())
    }
}

impl Drop for WebhookServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        // Wake the blocking accept() with a throwaway connection.
        let _ = TcpStream::connect_timeout(&self.addr, Duration::from_millis(500));
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// Starts the server on a background thread; `on_event` runs after every
/// accepted event so the caller can publish it at once instead of waiting for
/// the next poll. Port 0 picks a free port. Fails if the port is taken.
pub fn spawn_server(
    port: u16,
    store: WebhookStore,
    on_event: impl Fn() + Send + 'static,
) -> Result<WebhookServer, String> {
    let listener = TcpListener::bind(("127.0.0.1", port)).map_err(|e| e.to_string())?;
    let addr = listener.local_addr().map_err(|e| e.to_string())?;
    let stop = Arc::new(AtomicBool::new(false));
    let stopping = stop.clone();
    let thread = std::thread::Builder::new()
        .name("webhook".into())
        .spawn(move || {
            for conn in listener.incoming() {
                if stopping.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(stream) = conn else { continue };
                if serve(stream, &store) {
                    on_event();
                }
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(WebhookServer { addr, stop, thread: Some(thread) })
}

#[derive(Debug, PartialEq)]
struct Head {
    method: String,
    path: String,
    has_origin: bool,
    content_length: Option<usize>,
    chunked: bool,
}

/// Parses the request line and headers (everything before the blank line).
fn parse_head(head: &str) -> Option<Head> {
    let mut lines = head.split("\r\n");
    let mut parts = lines.next()?.split(' ');
    let method = parts.next().filter(|m| !m.is_empty())?.to_string();
    let target = parts.next()?;
    if !parts.next()?.starts_with("HTTP/1.") {
        return None;
    }
    let path = target.split('?').next().unwrap_or("").to_string();
    let mut parsed = Head { method, path, has_origin: false, content_length: None, chunked: false };
    for line in lines.filter(|l| !l.is_empty()) {
        let (name, value) = line.split_once(':')?;
        let value = value.trim();
        if name.eq_ignore_ascii_case("origin") {
            parsed.has_origin = true;
        } else if name.eq_ignore_ascii_case("content-length") {
            parsed.content_length = Some(value.parse().ok()?);
        } else if name.eq_ignore_ascii_case("transfer-encoding") {
            parsed.chunked = !value.eq_ignore_ascii_case("identity");
        }
    }
    Some(parsed)
}

fn find_blank_line(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

/// Reads one request: head plus a `Content-Length` body.
fn read_request(stream: &mut TcpStream) -> Result<(Head, Vec<u8>), (u16, &'static str)> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 4096];
    let head_end = loop {
        if let Some(i) = find_blank_line(&buf) {
            break i;
        }
        if buf.len() > MAX_HEAD {
            return Err((431, "request head too large"));
        }
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => return Err((400, "incomplete request")),
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
    };
    let head = std::str::from_utf8(&buf[..head_end]).ok().and_then(parse_head).ok_or((400, "bad request"))?;
    if head.chunked {
        return Err((411, "Content-Length required"));
    }
    let len = head.content_length.unwrap_or(0);
    if len > MAX_BODY {
        return Err((413, "body too large"));
    }
    let mut body = buf.split_off(head_end + 4);
    body.truncate(len);
    while body.len() < len {
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => return Err((400, "incomplete body")),
            Ok(n) => body.extend_from_slice(&chunk[..n.min(len - body.len())]),
        }
    }
    Ok((head, body))
}

fn reason(code: u16) -> &'static str {
    match code {
        200 => "OK",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        411 => "Length Required",
        413 => "Payload Too Large",
        422 => "Unprocessable Entity",
        431 => "Request Header Fields Too Large",
        _ => "Error",
    }
}

/// Answers one connection; true when an event was accepted.
fn serve(mut stream: TcpStream, store: &WebhookStore) -> bool {
    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));
    let (code, body, accepted, unread) = match read_request(&mut stream) {
        Ok((head, body)) => {
            let (code, body, accepted) = route(&head, &body, store);
            (code, body, accepted, false)
        }
        Err((code, error)) => (code, serde_json::json!({ "error": error }).to_string(), false, true),
    };
    let response = format!(
        "HTTP/1.1 {code} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        reason(code),
        body.len()
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
    if unread {
        // The client may still be sending (e.g. an oversized body). Closing
        // now would reset the connection and could discard our answer, so
        // signal end-of-response and drain a bounded amount first.
        let _ = stream.shutdown(Shutdown::Write);
        let mut sink = [0u8; 8192];
        let mut drained = 0;
        while drained < 2 * MAX_BODY {
            match stream.read(&mut sink) {
                Ok(0) | Err(_) => break,
                Ok(n) => drained += n,
            }
        }
    }
    accepted
}

/// Upstream also served `GET /api/snapshot`; it is left out here because any
/// local process could read task titles (often the user's prompts) from it.
fn route(head: &Head, body: &[u8], store: &WebhookStore) -> (u16, String, bool) {
    if head.has_origin {
        return (403, r#"{"error":"browser requests are not accepted"}"#.into(), false);
    }
    match (head.method.as_str(), head.path.as_str()) {
        ("GET", "/api/health") => (200, r#"{"ok":true}"#.into(), false),
        ("POST", "/api/event") => {
            let v: Value = match serde_json::from_slice(body) {
                Ok(v) => v,
                Err(e) => return (400, serde_json::json!({ "error": e.to_string() }).to_string(), false),
            };
            match store.apply(&v, now_ms()) {
                Ok(id) => (200, serde_json::json!({ "ok": true, "id": id }).to_string(), true),
                Err(e) => (422, serde_json::json!({ "error": e }).to_string(), false),
            }
        }
        _ => (404, r#"{"error":"not found"}"#.into(), false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn claude_hook_lifecycle() {
        let st = WebhookStore::default();
        let t0 = 1_000_000;
        st.apply(
            &json!({"hook_event_name":"UserPromptSubmit","session_id":"abc","prompt":"add tests","cwd":"D:/x"}),
            t0,
        )
        .unwrap();
        let s = &st.snapshot(t0)[0];
        assert_eq!(s.id, "claude:abc");
        assert_eq!(s.title, "add tests");
        assert_eq!(s.status, AgentStatus::Running);
        assert_eq!(s.started_at, t0);

        st.apply(&json!({"hook_event_name":"PreToolUse","session_id":"abc","tool_name":"Bash","tool_input":{"command":"cargo test"}}), t0 + 10).unwrap();
        assert_eq!(st.snapshot(t0 + 10)[0].action, "Bash · cargo test");

        st.apply(
            &json!({"hook_event_name":"Notification","session_id":"abc","message":"Claude needs permission"}),
            t0 + 20,
        )
        .unwrap();
        assert_eq!(st.snapshot(t0 + 20)[0].status, AgentStatus::Waiting);

        st.apply(&json!({"hook_event_name":"Stop","session_id":"abc"}), t0 + 30).unwrap();
        let s = &st.snapshot(t0 + 30)[0];
        assert_eq!(s.status, AgentStatus::Done);
        assert_eq!(s.finished_at, Some(t0 + 30));
        assert_eq!(s.started_at, t0);
        assert!(st.snapshot(t0 + 30 + DONE_TTL_MS + 1).is_empty());
    }

    #[test]
    fn generic_events_and_errors() {
        let st = WebhookStore::default();
        st.apply(&json!({"agent":"codex","sessionId":"s1","event":"start","title":"Refactor"}), 0).unwrap();
        st.apply(&json!({"agent":"codex","sessionId":"s1","event":"tool","action":"Running tests"}), 5).unwrap();
        let s = &st.snapshot(5)[0];
        assert_eq!((s.kind, s.title.as_str(), s.action.as_str()), (AgentKind::Codex, "Refactor", "Running tests"));
        st.apply(&json!({"agent":"codex","sessionId":"s1","event":"end"}), 6).unwrap();
        assert!(st.snapshot(6).is_empty());

        assert!(st.apply(&json!({"event":"start","sessionId":"x"}), 0).is_err());
        assert!(st.apply(&json!({"agent":"cursor","sessionId":"x","event":"start"}), 0).is_err());
        assert!(st.apply(&json!({"agent":"claude","event":"start"}), 0).is_err());
        assert!(st.apply(&json!({"agent":"claude","sessionId":"x","event":"dance"}), 0).is_err());
    }

    #[test]
    fn stale_active_entries_expire() {
        let st = WebhookStore::default();
        st.apply(&json!({"agent":"t3","sessionId":"s","event":"running"}), 0).unwrap();
        assert_eq!(st.snapshot(STALE_TOOL_MS).len(), 1);
        assert!(st.snapshot(STALE_TOOL_MS + 1).is_empty());
    }

    #[test]
    fn http_roundtrip() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let store = WebhookStore::default();
        let events = Arc::new(AtomicUsize::new(0));
        let counter = events.clone();
        let server = spawn_server(0, store.clone(), move || {
            counter.fetch_add(1, Ordering::SeqCst);
        })
        .unwrap();
        let port = server.port().unwrap();
        let send = |extra: &str, body: &str| {
            let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
            use std::io::Write;
            write!(
                stream,
                "POST /api/event HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .unwrap();
            let mut resp = String::new();
            stream.read_to_string(&mut resp).unwrap();
            resp
        };
        let body = r#"{"agent":"claude","sessionId":"h1","event":"start","title":"via http"}"#;
        let resp = send("", body);
        assert!(resp.starts_with("HTTP/1.1 200"), "{resp}");
        assert_eq!(store.snapshot(now_ms())[0].title, "via http");
        assert_eq!(events.load(Ordering::SeqCst), 1);

        // Browser-originated requests are refused.
        let resp = send("Origin: https://evil.example\r\n", body);
        assert!(resp.starts_with("HTTP/1.1 403"), "{resp}");
        assert_eq!(events.load(Ordering::SeqCst), 1);

        // Every response closes the connection, even when the client asks
        // for keep-alive.
        let resp = send("Connection: keep-alive\r\n", body);
        assert!(resp.contains("Connection: close"), "{resp}");

        // Oversized and chunked bodies are refused.
        let big = format!(r#"{{"pad":"{}"}}"#, "x".repeat(MAX_BODY));
        assert!(send("", &big).starts_with("HTTP/1.1 413"));
        assert!(send("Transfer-Encoding: chunked\r\n", "0\r\n\r\n").starts_with("HTTP/1.1 411"));

        // Dropping the server frees the port.
        drop(server);
        assert!(std::net::TcpStream::connect(("127.0.0.1", port)).is_err());
    }

    #[test]
    fn parse_head_accepts_only_http1_and_reads_the_headers_we_need() {
        let h = parse_head("POST /api/event?x=1 HTTP/1.1\r\nHost: a\r\norigin: b\r\nCONTENT-LENGTH: 12").unwrap();
        assert_eq!(
            h,
            Head {
                method: "POST".into(),
                path: "/api/event".into(),
                has_origin: true,
                content_length: Some(12),
                chunked: false
            }
        );
        assert!(parse_head("GET / HTTP/2").is_none());
        assert!(parse_head("GET /").is_none());
        assert!(parse_head("POST / HTTP/1.1\r\nContent-Length: -1").is_none());
        assert!(parse_head("POST / HTTP/1.1\r\nno colon").is_none());
        assert!(parse_head("POST / HTTP/1.1\r\nTransfer-Encoding: chunked").unwrap().chunked);
    }
}
