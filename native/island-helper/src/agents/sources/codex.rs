//! Codex: tails the most recently written `~/.codex/sessions/**/rollout-*.jsonl`.
//! Thread names come from `~/.codex/session_index.jsonl` (read-only).

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::files::{read_first_line, read_tail_lines, recent_files, FileStamp};
use super::{describe_tool, Source, DONE_TTL_MS, STALE_MS, STALE_TOOL_MS};
use crate::agents::model::{truncate_chars, AgentKind, AgentSession, AgentStatus};
use crate::agents::timeutil::{normalize_epoch, parse_ts};

const TAIL_BYTES: u64 = 512 * 1024;
const TAIL_BYTES_MAX: u64 = 4 * 1024 * 1024;
const TURN_SEARCH_MAX: u64 = 8 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq)]
pub enum Phase {
    Running { tool_pending: bool, waiting: bool },
    Done { at: i64, aborted: bool },
}

#[derive(Debug, Clone)]
pub struct ParsedCodex {
    pub session_id: String,
    pub prompt: String,
    pub action: String,
    pub phase: Phase,
    pub turn_started: i64,
    pub saw_turn_start: bool,
    pub last_activity: i64,
    pub cwd: Option<String>,
    pub model: Option<String>,
}

pub struct CodexSource {
    root: PathBuf,
    index_path: PathBuf,
    index: HashMap<String, String>,
    index_stamp: (i64, u64),
    cache: HashMap<PathBuf, (i64, u64, Option<ParsedCodex>)>,
}

impl CodexSource {
    pub fn new(codex_home: PathBuf) -> Self {
        Self {
            root: codex_home.join("sessions"),
            index_path: codex_home.join("session_index.jsonl"),
            index: HashMap::new(),
            index_stamp: (0, 0),
            cache: HashMap::new(),
        }
    }

    fn refresh_index(&mut self) {
        let Ok(meta) = std::fs::metadata(&self.index_path) else { return };
        let stamp = (meta.modified().map(super::files::system_time_ms).unwrap_or(0), meta.len());
        if stamp == self.index_stamp {
            return;
        }
        self.index_stamp = stamp;
        // Only the tail matters: recent threads are appended at the end.
        if let Ok((lines, _)) = read_tail_lines(&self.index_path, 256 * 1024) {
            for line in lines {
                if let Ok(v) = serde_json::from_str::<Value>(&line) {
                    if let (Some(id), Some(name)) =
                        (v.get("id").and_then(Value::as_str), v.get("thread_name").and_then(Value::as_str))
                    {
                        self.index.insert(id.to_string(), name.to_string());
                    }
                }
            }
        }
    }

    pub fn parse_file(stamp: &FileStamp, prev: Option<&ParsedCodex>) -> Option<ParsedCodex> {
        let id = session_id_from_path(&stamp.path)?;
        let mut window = TAIL_BYTES;
        let mut found = loop {
            let (lines, whole) = read_tail_lines(&stamp.path, window).ok()?;
            match parse_lines(&id, &lines) {
                Some(mut p) => {
                    if p.saw_turn_start || whole || !matches!(p.phase, Phase::Running { .. }) {
                        break p;
                    }
                    if let Some(old) = prev.filter(|o| o.turn_started > 0) {
                        p.turn_started = old.turn_started;
                        p.saw_turn_start = old.saw_turn_start;
                        break p;
                    }
                    if window >= TURN_SEARCH_MAX {
                        break p;
                    }
                }
                None if whole || window >= TAIL_BYTES_MAX => return None,
                None => {}
            }
            window *= 4;
        };
        if found.cwd.is_none() {
            found.cwd = prev.and_then(|o| o.cwd.clone()).or_else(|| {
                read_first_line(&stamp.path, 1024 * 1024)
                    .ok()
                    .flatten()
                    .and_then(|l| serde_json::from_str::<Value>(&l).ok())
                    .and_then(|v| v.pointer("/payload/cwd")?.as_str().map(str::to_string))
            });
        }
        Some(found)
    }
}

/// `rollout-2026-11-08T22-45-15-01a1bf0d-d001-7970-a179-1e34a7c281ed.jsonl` -> uuid.
pub fn session_id_from_path(path: &Path) -> Option<String> {
    let stem = path.file_stem()?.to_str()?;
    if stem.len() >= 36 && stem.is_char_boundary(stem.len() - 36) {
        Some(stem[stem.len() - 36..].to_string())
    } else {
        Some(stem.to_string())
    }
}

impl Source for CodexSource {
    fn kind(&self) -> AgentKind {
        AgentKind::Codex
    }

    fn collect(&mut self, now: i64) -> Result<Vec<AgentSession>, String> {
        if !self.root.exists() {
            return Err(format!("{} not found", self.root.display()));
        }
        self.refresh_index();
        // sessions/YYYY/MM/DD/rollout-*.jsonl
        let files = recent_files(&self.root, 3, "jsonl", now - STALE_TOOL_MS, 24);
        let mut out = Vec::new();
        let mut seen = Vec::with_capacity(files.len());
        for stamp in &files {
            seen.push(stamp.path.clone());
            let parsed = match self.cache.get(&stamp.path) {
                Some((m, l, p)) if *m == stamp.mtime_ms && *l == stamp.len => p.clone(),
                cached => {
                    let prev = cached.and_then(|(_, _, p)| p.as_ref());
                    let p = Self::parse_file(stamp, prev);
                    self.cache.insert(stamp.path.clone(), (stamp.mtime_ms, stamp.len, p.clone()));
                    p
                }
            };
            let Some(p) = parsed else { continue };
            let name = self.index.get(&p.session_id).cloned();
            if let Some(s) = evaluate(&p, name, stamp.mtime_ms, now) {
                out.push(s);
            }
        }
        self.cache.retain(|k, _| seen.contains(k));
        Ok(out)
    }
}

pub fn evaluate(p: &ParsedCodex, thread_name: Option<String>, mtime_ms: i64, now: i64) -> Option<AgentSession> {
    let last = p.last_activity.max(mtime_ms);
    let mut s = AgentSession::new(AgentKind::Codex, &p.session_id, "jsonl");
    s.title = thread_name
        .filter(|n| !n.trim().is_empty())
        .map(|n| truncate_chars(&n, 48))
        .or_else(|| (!p.prompt.is_empty()).then(|| p.prompt.clone()))
        .or_else(|| p.cwd.as_deref().and_then(|c| c.rsplit(['/', '\\']).next()).map(str::to_string))
        .unwrap_or_else(|| "Codex".to_string());
    s.action = p.action.clone();
    s.started_at = if p.turn_started > 0 { p.turn_started } else { last };
    s.updated_at = last;
    s.cwd = p.cwd.clone();
    s.model = p.model.clone();
    match p.phase {
        Phase::Running { tool_pending, waiting } => {
            let stale = if tool_pending || waiting { STALE_TOOL_MS } else { STALE_MS };
            if now - last > stale {
                return None;
            }
            s.status = if waiting { AgentStatus::Waiting } else { AgentStatus::Running };
        }
        Phase::Done { at, aborted } => {
            if now - at > DONE_TTL_MS {
                return None;
            }
            s.status = if aborted { AgentStatus::Error } else { AgentStatus::Done };
            s.finished_at = Some(at);
        }
    }
    Some(s)
}

fn user_text(item: &Value) -> Option<String> {
    let content = item.get("content")?.as_array()?;
    let text = content.iter().filter_map(|c| c.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join(" ");
    let t = text.trim();
    // Skip injected context blocks (AGENTS.md, environment, instructions).
    if t.is_empty() || t.starts_with('<') || t.starts_with('#') {
        None
    } else {
        Some(t.to_string())
    }
}

fn describe_codex_call(name: &str, payload: &Value) -> String {
    // function_call: `arguments` is a JSON string; custom_tool_call: `input` is raw text.
    if let Some(args) = payload.get("arguments").and_then(Value::as_str) {
        if let Ok(v) = serde_json::from_str::<Value>(args) {
            let mut v = v;
            if let Some(cmd) = v.get("command").and_then(Value::as_array) {
                let joined = cmd.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" ");
                v["command"] = Value::String(joined);
            }
            return describe_tool(name, &v);
        }
    }
    if let Some(input) = payload.get("input").and_then(Value::as_str) {
        let first = input.lines().find(|l| !l.trim().is_empty()).unwrap_or("");
        if !first.is_empty() {
            return format!("{name} · {}", truncate_chars(first, 60));
        }
    }
    name.to_string()
}

pub fn parse_lines(session_id: &str, lines: &[String]) -> Option<ParsedCodex> {
    let mut prompt = String::new();
    let mut action = String::new();
    let mut phase: Option<Phase> = None;
    let mut turn_started = 0i64;
    let mut first_ts = 0i64;
    let mut last_activity = 0i64;
    let mut cwd = None;
    let mut model = None;

    for line in lines {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        let ty = v.get("type").and_then(Value::as_str).unwrap_or("");
        let ts = v.get("timestamp").and_then(Value::as_str).and_then(parse_ts).unwrap_or(0);
        if ts > 0 {
            if first_ts == 0 {
                first_ts = ts;
            }
            last_activity = last_activity.max(ts);
        }
        let payload = v.get("payload").cloned().unwrap_or(Value::Null);
        let pty = payload.get("type").and_then(Value::as_str).unwrap_or("");
        match ty {
            "session_meta" | "turn_context" => {
                if let Some(c) = payload.get("cwd").and_then(Value::as_str) {
                    cwd = Some(c.to_string());
                }
                if let Some(m) = payload.get("model").and_then(Value::as_str) {
                    model = Some(m.to_string());
                }
            }
            "event_msg" => match pty {
                "task_started" => {
                    turn_started = payload.get("started_at").and_then(Value::as_i64).map(normalize_epoch).unwrap_or(ts);
                    phase = Some(Phase::Running { tool_pending: false, waiting: false });
                    action = "Thinking".into();
                }
                "task_complete" => {
                    let at = payload.get("completed_at").and_then(Value::as_i64).map(normalize_epoch).unwrap_or(ts);
                    phase = Some(Phase::Done { at, aborted: false });
                    action = "Done".into();
                }
                "turn_aborted" => {
                    phase = Some(Phase::Done { at: ts, aborted: true });
                    action = "Interrupted".into();
                }
                "thread_settings_applied" => {
                    if let Some(m) = payload.pointer("/thread_settings/model").and_then(Value::as_str) {
                        model = Some(m.to_string());
                    }
                }
                "item_completed" => {
                    let item = payload.get("item").cloned().unwrap_or(Value::Null);
                    if item.get("type").and_then(Value::as_str) == Some("UserMessage") {
                        if let Some(t) = user_text(&item) {
                            prompt = truncate_chars(&t, 48);
                        }
                    }
                }
                "user_message" => {
                    if let Some(t) = payload.get("message").and_then(Value::as_str) {
                        if !t.trim().is_empty() {
                            prompt = truncate_chars(t, 48);
                        }
                    }
                }
                t if t.ends_with("approval_request") => {
                    phase = Some(Phase::Running { tool_pending: true, waiting: true });
                    action = "Waiting for approval".into();
                }
                _ => {}
            },
            "response_item" => {
                if matches!(phase, Some(Phase::Done { .. })) {
                    continue;
                }
                match pty {
                    "function_call" | "custom_tool_call" | "local_shell_call" => {
                        let name = payload.get("name").and_then(Value::as_str).unwrap_or("tool");
                        action = describe_codex_call(name, &payload);
                        phase = Some(Phase::Running { tool_pending: true, waiting: false });
                    }
                    "function_call_output" | "custom_tool_call_output" => {
                        action = "Thinking".into();
                        phase = Some(Phase::Running { tool_pending: false, waiting: false });
                    }
                    "reasoning" => action = "Thinking".into(),
                    "message" => match payload.get("role").and_then(Value::as_str) {
                        Some("assistant") => action = "Writing".into(),
                        Some("user") => {
                            if let Some(t) = user_text(&payload) {
                                prompt = truncate_chars(&t, 48);
                            }
                        }
                        _ => {}
                    },
                    _ => {}
                }
            }
            _ => {}
        }
    }

    let phase = phase?;
    Some(ParsedCodex {
        session_id: session_id.to_string(),
        prompt,
        action,
        phase,
        turn_started: if turn_started > 0 { turn_started } else { first_ts },
        saw_turn_start: turn_started > 0,
        last_activity,
        cwd,
        model,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn l(s: &str) -> String {
        s.to_string()
    }

    fn base() -> Vec<String> {
        vec![
            l(
                r#"{"timestamp":"2026-11-09T06:45:25.160Z","type":"event_msg","payload":{"type":"task_started","turn_id":"t1","started_at":1794206725}}"#,
            ),
            l(
                r#"{"timestamp":"2026-11-09T06:45:26.737Z","type":"turn_context","payload":{"turn_id":"t1","cwd":"D:\\Codex\\bu-l","model":"gpt-6.1"}}"#,
            ),
            l(
                r#"{"timestamp":"2026-11-09T06:45:27.757Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","content":[{"type":"text","text":"refactor the parser"}]}}}"#,
            ),
            l(
                r#"{"timestamp":"2026-11-09T06:45:30.000Z","type":"response_item","payload":{"type":"function_call","name":"exec_command","arguments":"{\"cmd\":\"cargo build\"}"}}"#,
            ),
        ]
    }

    #[test]
    fn running_tool_call() {
        let p = parse_lines("abc", &base()).unwrap();
        assert_eq!(p.phase, Phase::Running { tool_pending: true, waiting: false });
        assert_eq!(p.action, "exec_command · cargo build");
        assert_eq!(p.turn_started, 1_794_206_725_000);
        assert_eq!(p.prompt, "refactor the parser");
        assert_eq!(p.cwd.as_deref(), Some("D:\\Codex\\bu-l"));
        let s = evaluate(&p, Some("Parser work".into()), 0, p.last_activity + 1000).unwrap();
        assert_eq!(s.title, "Parser work");
        assert_eq!(s.status, AgentStatus::Running);
        assert_eq!(s.id, "codex:abc");
    }

    #[test]
    fn complete_and_aborted() {
        let mut lines = base();
        lines.push(l(r#"{"timestamp":"2026-11-09T06:45:37.973Z","type":"event_msg","payload":{"type":"task_complete","completed_at":1794206737}}"#));
        let p = parse_lines("abc", &lines).unwrap();
        assert_eq!(p.phase, Phase::Done { at: 1_794_206_737_000, aborted: false });
        let s = evaluate(&p, None, 0, 1_794_206_737_000 + 5_000).unwrap();
        assert_eq!(s.status, AgentStatus::Done);
        assert_eq!(s.title, "refactor the parser");
        assert!(evaluate(&p, None, 0, 1_794_206_737_000 + DONE_TTL_MS + 1).is_none());

        let mut lines = base();
        lines.push(l(r#"{"timestamp":"2026-11-09T07:05:10.489Z","type":"event_msg","payload":{"type":"turn_aborted","reason":"interrupted"}}"#));
        let p = parse_lines("abc", &lines).unwrap();
        assert!(matches!(p.phase, Phase::Done { aborted: true, .. }));
    }

    #[test]
    fn approval_request_is_waiting() {
        let mut lines = base();
        lines.push(l(r#"{"timestamp":"2026-11-09T06:45:31.000Z","type":"event_msg","payload":{"type":"exec_approval_request","command":["rm","-rf","x"]}}"#));
        let p = parse_lines("abc", &lines).unwrap();
        let s = evaluate(&p, None, 0, p.last_activity + 1000).unwrap();
        assert_eq!(s.status, AgentStatus::Waiting);
    }

    #[test]
    fn id_from_rollout_name() {
        let p = Path::new("rollout-2026-11-08T22-45-15-01a1bf0d-d001-7970-a179-1e34a7c281ed.jsonl");
        assert_eq!(session_id_from_path(p).as_deref(), Some("01a1bf0d-d001-7970-a179-1e34a7c281ed"));
    }
}
