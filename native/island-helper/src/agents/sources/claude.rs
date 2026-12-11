//! Claude Code: tails the most recently written `~/.claude/projects/*/*.jsonl`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::files::{read_tail_lines, recent_files, FileStamp};
use super::{describe_tool, Source, DONE_TTL_MS, STALE_MS, STALE_TOOL_MS};
use crate::agents::model::{truncate_chars, AgentKind, AgentSession, AgentStatus};
use crate::agents::timeutil::parse_ts;

const TAIL_BYTES: u64 = 512 * 1024;
const TAIL_BYTES_MAX: u64 = 4 * 1024 * 1024;
/// How far back to look for the prompt that started a long-running turn.
const TURN_SEARCH_MAX: u64 = 8 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq)]
pub enum Phase {
    Running { tool_pending: bool },
    Done { at: i64, interrupted: bool },
}

#[derive(Debug, Clone)]
pub struct ParsedClaude {
    pub session_id: String,
    pub title: String,
    pub action: String,
    pub phase: Phase,
    pub turn_started: i64,
    /// Whether the window contained the prompt that started the current turn.
    pub saw_turn_start: bool,
    pub last_activity: i64,
    pub cwd: Option<String>,
    pub model: Option<String>,
    pub entrypoint: Option<String>,
}

pub struct ClaudeSource {
    root: PathBuf,
    /// Skip sessions launched by T3 Code (they are reported by the T3 source).
    pub skip_t3_sessions: bool,
    cache: HashMap<PathBuf, (i64, u64, Option<ParsedClaude>)>,
}

impl ClaudeSource {
    pub fn new(root: PathBuf) -> Self {
        Self { root, skip_t3_sessions: true, cache: HashMap::new() }
    }

    /// Parses the file tail. `prev` is the previous parse of the same file:
    /// if the new window no longer reaches back to the turn's prompt, the
    /// earlier turn start is carried over instead of re-reading megabytes.
    pub fn parse_file(stamp: &FileStamp, prev: Option<&ParsedClaude>) -> Option<ParsedClaude> {
        let id = stamp.path.file_stem()?.to_str()?.to_string();
        let mut window = TAIL_BYTES;
        loop {
            let (lines, whole) = read_tail_lines(&stamp.path, window).ok()?;
            match parse_lines(&id, &lines) {
                Some(mut p) => {
                    if p.saw_turn_start || whole || !matches!(p.phase, Phase::Running { .. }) {
                        return Some(p);
                    }
                    // Only a still-running previous parse is the same turn; after a
                    // finished one, a new prompt started a new turn: search for it.
                    let same_turn = |o: &&ParsedClaude| o.turn_started > 0 && matches!(o.phase, Phase::Running { .. });
                    if let Some(old) = prev.filter(same_turn) {
                        p.turn_started = old.turn_started;
                        p.saw_turn_start = old.saw_turn_start;
                        return Some(p);
                    }
                    if window >= TURN_SEARCH_MAX {
                        return Some(p);
                    }
                }
                None if whole || window >= TAIL_BYTES_MAX => return None,
                None => {}
            }
            window *= 4;
        }
    }
}

impl Source for ClaudeSource {
    fn kind(&self) -> AgentKind {
        AgentKind::Claude
    }

    fn configure(&mut self, settings: &crate::agents::AgentsConfig) {
        self.skip_t3_sessions = settings.dedupe_t3_claude;
    }

    fn collect(&mut self, now: i64) -> Result<Vec<AgentSession>, String> {
        if !self.root.exists() {
            return Err(format!("{} not found", self.root.display()));
        }
        let files = recent_files(&self.root, 1, "jsonl", now - STALE_TOOL_MS, 24);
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
            if self.skip_t3_sessions && p.entrypoint.as_deref() == Some("t3-code") {
                continue;
            }
            if let Some(s) = evaluate(&p, stamp.mtime_ms, now, &stamp.path) {
                out.push(s);
            }
        }
        self.cache.retain(|k, _| seen.contains(k));
        Ok(out)
    }
}

/// Turns a parsed tail into a session if it is active or recently finished.
pub fn evaluate(p: &ParsedClaude, mtime_ms: i64, now: i64, path: &Path) -> Option<AgentSession> {
    let last = p.last_activity.max(mtime_ms);
    let mut s = AgentSession::new(AgentKind::Claude, &p.session_id, "jsonl");
    s.title = if p.title.is_empty() {
        p.cwd
            .as_deref()
            .and_then(|c| c.rsplit(['/', '\\']).next())
            .unwrap_or_else(|| path.file_stem().and_then(|x| x.to_str()).unwrap_or("Claude"))
            .to_string()
    } else {
        p.title.clone()
    };
    s.action = p.action.clone();
    s.started_at = if p.turn_started > 0 { p.turn_started } else { last };
    s.updated_at = last;
    s.cwd = p.cwd.clone();
    s.model = p.model.clone();
    match p.phase {
        Phase::Running { tool_pending } => {
            let stale = if tool_pending { STALE_TOOL_MS } else { STALE_MS };
            if now - last > stale {
                return None;
            }
            s.status = AgentStatus::Running;
        }
        Phase::Done { at, interrupted } => {
            if now - at > DONE_TTL_MS {
                return None;
            }
            s.status = if interrupted { AgentStatus::Error } else { AgentStatus::Done };
            s.finished_at = Some(at);
        }
    }
    Some(s)
}

fn is_prompt_text(t: &str) -> bool {
    let t = t.trim_start();
    !t.is_empty()
        && !t.starts_with("<command-")
        && !t.starts_with("<local-command")
        && !t.starts_with("<system-reminder>")
        && !t.starts_with("Caveat:")
}

/// Parses JSONL lines (oldest first). Returns `None` if no conversational
/// record was found (caller may retry with a larger window).
pub fn parse_lines(session_id: &str, lines: &[String]) -> Option<ParsedClaude> {
    let mut agent_name = String::new();
    let mut custom_title = String::new();
    let mut last_prompt = String::new();
    let mut first_prompt = String::new();
    let mut action = String::new();
    let mut phase: Option<Phase> = None;
    let mut turn_started = 0i64;
    let mut first_ts = 0i64;
    let mut last_activity = 0i64;
    let mut cwd = None;
    let mut model = None;
    let mut entrypoint = None;

    for line in lines {
        // Cheap pre-filter: request dumps can be huge and carry nothing we need.
        if line.contains("\"type\":\"api-request") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        let ty = v.get("type").and_then(Value::as_str).unwrap_or("");
        let str_of = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        match ty {
            "agent-name" => agent_name = str_of("agentName"),
            "custom-title" => custom_title = str_of("customTitle"),
            "summary" if custom_title.is_empty() => custom_title = str_of("summary"),
            "last-prompt" => last_prompt = str_of("lastPrompt"),
            _ => {}
        }
        if !matches!(ty, "user" | "assistant" | "system") {
            continue;
        }
        if v.get("isSidechain").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        if let Some(c) = v.get("cwd").and_then(Value::as_str) {
            cwd = Some(c.to_string());
        }
        if let Some(e) = v.get("entrypoint").and_then(Value::as_str) {
            entrypoint = Some(e.to_string());
        }
        let ts = v.get("timestamp").and_then(Value::as_str).and_then(parse_ts).unwrap_or(0);
        if ts > 0 {
            if first_ts == 0 {
                first_ts = ts;
            }
            last_activity = last_activity.max(ts);
        }
        let msg = v.get("message");
        let content = msg.and_then(|m| m.get("content"));

        match ty {
            "user" => {
                if v.get("isMeta").and_then(Value::as_bool) == Some(true) {
                    continue;
                }
                let mut prompt: Option<String> = None;
                let mut tool_result = false;
                match content {
                    Some(Value::String(t)) => prompt = Some(t.clone()),
                    Some(Value::Array(items)) => {
                        for it in items {
                            match it.get("type").and_then(Value::as_str) {
                                Some("tool_result") => tool_result = true,
                                Some("text") if prompt.is_none() => {
                                    prompt = it.get("text").and_then(Value::as_str).map(str::to_string);
                                }
                                _ => {}
                            }
                        }
                    }
                    _ => {}
                }
                if tool_result {
                    phase = Some(Phase::Running { tool_pending: false });
                    action = "Thinking".into();
                } else if let Some(t) = prompt {
                    if t.starts_with("[Request interrupted") {
                        phase = Some(Phase::Done { at: ts, interrupted: true });
                        action = "Interrupted".into();
                    } else if is_prompt_text(&t) {
                        if first_prompt.is_empty() {
                            first_prompt = t.clone();
                        }
                        turn_started = ts;
                        phase = Some(Phase::Running { tool_pending: false });
                        action = "Thinking".into();
                    }
                }
            }
            "assistant" => {
                if let Some(m) = msg.and_then(|m| m.get("model")).and_then(Value::as_str) {
                    if !m.starts_with('<') {
                        model = Some(m.to_string());
                    }
                }
                let stop = msg.and_then(|m| m.get("stop_reason")).and_then(Value::as_str).unwrap_or("");
                let items = content.and_then(Value::as_array).cloned().unwrap_or_default();
                let mut has_text = false;
                let mut tool: Option<String> = None;
                for it in &items {
                    match it.get("type").and_then(Value::as_str) {
                        Some("tool_use") => {
                            let name = it.get("name").and_then(Value::as_str).unwrap_or("tool");
                            let input = it.get("input").cloned().unwrap_or(Value::Null);
                            tool = Some(describe_tool(name, &input));
                        }
                        Some("text") => has_text = true,
                        _ => {}
                    }
                }
                if let Some(t) = tool {
                    action = t;
                    phase = Some(Phase::Running { tool_pending: true });
                } else if has_text && matches!(stop, "end_turn" | "stop_sequence" | "max_tokens") {
                    phase = Some(Phase::Done { at: ts, interrupted: false });
                    action = "Done".into();
                } else if has_text {
                    action = "Writing".into();
                    phase = Some(Phase::Running { tool_pending: false });
                } else {
                    action = "Thinking".into();
                    if !matches!(phase, Some(Phase::Done { .. })) {
                        phase = Some(Phase::Running { tool_pending: false });
                    }
                }
            }
            "system" => {
                let sub = v.get("subtype").and_then(Value::as_str).unwrap_or("");
                if matches!(sub, "stop_hook_summary" | "turn_duration") && matches!(phase, Some(Phase::Running { .. }))
                {
                    phase = Some(Phase::Done { at: ts, interrupted: false });
                    action = "Done".into();
                }
            }
            _ => {}
        }
    }

    let phase = phase?;
    let title = [agent_name, custom_title, last_prompt, first_prompt]
        .into_iter()
        .find(|t| !t.trim().is_empty())
        .map(|t| truncate_chars(&t, 48))
        .unwrap_or_default();
    Some(ParsedClaude {
        session_id: session_id.to_string(),
        title,
        action,
        phase,
        turn_started: if turn_started > 0 { turn_started } else { first_ts },
        saw_turn_start: turn_started > 0,
        last_activity,
        cwd,
        model,
        entrypoint,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn l(s: &str) -> String {
        s.to_string()
    }

    fn running_fixture() -> Vec<String> {
        vec![
            l(r#"{"type":"custom-title","customTitle":"fix login bug","sessionId":"s1"}"#),
            l(
                r#"{"type":"user","isSidechain":false,"cwd":"D:\\proj\\web","entrypoint":"cli","timestamp":"2026-12-07T10:00:00.000Z","message":{"role":"user","content":"please fix the login bug"}}"#,
            ),
            l(r#"{"type":"api-request","sessionId":"s1","params":{"model":"x"}}"#),
            l(
                r#"{"type":"assistant","isSidechain":false,"timestamp":"2026-12-07T10:00:05.000Z","message":{"model":"claude-opus-5-5","stop_reason":"tool_use","content":[{"type":"tool_use","name":"Bash","input":{"command":"cargo test","description":"Run the test suite"}}]}}"#,
            ),
        ]
    }

    #[test]
    fn running_with_pending_tool() {
        let p = parse_lines("s1", &running_fixture()).unwrap();
        assert_eq!(p.title, "fix login bug");
        assert_eq!(p.action, "Bash · Run the test suite");
        assert_eq!(p.phase, Phase::Running { tool_pending: true });
        assert_eq!(p.model.as_deref(), Some("claude-opus-5-5"));
        assert_eq!(p.cwd.as_deref(), Some("D:\\proj\\web"));
        let started = parse_ts("2026-12-07T10:00:00.000Z").unwrap();
        assert_eq!(p.turn_started, started);

        let s = evaluate(&p, 0, started + 60_000, Path::new("s1.jsonl")).unwrap();
        assert_eq!(s.status, AgentStatus::Running);
        assert_eq!(s.id, "claude:s1");
        // Long tool calls survive the normal stale window, but not forever.
        assert!(evaluate(&p, 0, started + STALE_MS + 60_000, Path::new("x")).is_some());
        assert!(evaluate(&p, 0, started + STALE_TOOL_MS + 60_000, Path::new("x")).is_none());
    }

    #[test]
    fn done_after_end_turn_and_stop_hook() {
        let mut lines = running_fixture();
        lines.push(l(r#"{"type":"user","timestamp":"2026-12-07T10:00:09.000Z","message":{"role":"user","content":[{"type":"tool_result","content":"ok"}]}}"#));
        lines.push(l(r#"{"type":"assistant","timestamp":"2026-12-07T10:00:12.000Z","message":{"stop_reason":"end_turn","content":[{"type":"text","text":"All tests pass."}]}}"#));
        lines.push(l(r#"{"type":"system","subtype":"stop_hook_summary","timestamp":"2026-12-07T10:00:13.000Z"}"#));
        let p = parse_lines("s1", &lines).unwrap();
        let at = parse_ts("2026-12-07T10:00:12.000Z").unwrap();
        assert_eq!(p.phase, Phase::Done { at, interrupted: false });
        let s = evaluate(&p, 0, at + 10_000, Path::new("x")).unwrap();
        assert_eq!(s.status, AgentStatus::Done);
        assert_eq!(s.finished_at, Some(at));
        assert!(evaluate(&p, 0, at + DONE_TTL_MS + 1, Path::new("x")).is_none());
    }

    #[test]
    fn new_prompt_after_done_restarts_turn() {
        let mut lines = running_fixture();
        lines.push(l(r#"{"type":"system","subtype":"stop_hook_summary","timestamp":"2026-12-07T10:00:13.000Z"}"#));
        lines.push(l(r#"{"type":"user","timestamp":"2026-12-07T10:05:00.000Z","message":{"role":"user","content":"now add docs"}}"#));
        let p = parse_lines("s1", &lines).unwrap();
        assert_eq!(p.phase, Phase::Running { tool_pending: false });
        assert_eq!(p.turn_started, parse_ts("2026-12-07T10:05:00.000Z").unwrap());
        assert_eq!(p.action, "Thinking");
    }

    #[test]
    fn interrupted_and_meta_and_sidechain() {
        let lines = vec![
            l(r#"{"type":"user","timestamp":"2026-12-07T10:00:00.000Z","message":{"content":"go"}}"#),
            l(
                r#"{"type":"user","isMeta":true,"timestamp":"2026-12-07T10:00:01.000Z","message":{"content":"meta stuff"}}"#,
            ),
            l(
                r#"{"type":"assistant","isSidechain":true,"timestamp":"2026-12-07T10:00:02.000Z","message":{"stop_reason":"end_turn","content":[{"type":"text","text":"sub"}]}}"#,
            ),
            l(
                r#"{"type":"user","timestamp":"2026-12-07T10:00:03.000Z","message":{"content":[{"type":"text","text":"[Request interrupted by user]"}]}}"#,
            ),
        ];
        let p = parse_lines("s2", &lines).unwrap();
        assert!(matches!(p.phase, Phase::Done { interrupted: true, .. }));
        assert_eq!(p.title, "go");
    }

    #[test]
    fn no_conversation_returns_none() {
        let lines = vec![l(r#"{"type":"custom-title","customTitle":"x"}"#), l("not json")];
        assert!(parse_lines("s", &lines).is_none());
    }

    #[test]
    fn turn_start_found_beyond_tail_window_and_carried_over() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("big.jsonl");
        let mut f = std::fs::File::create(&path).unwrap();
        writeln!(f, r#"{{"type":"user","timestamp":"2026-12-07T10:00:00.000Z","message":{{"content":"long task"}}}}"#)
            .unwrap();
        let filler = "x".repeat(2000);
        for i in 0..400 {
            writeln!(f, r#"{{"type":"assistant","timestamp":"2026-12-07T10:{:02}:{:02}.000Z","message":{{"stop_reason":"tool_use","content":[{{"type":"tool_use","name":"Bash","input":{{"command":"{filler}"}}}}]}}}}"#, 1 + i / 60, i % 60).unwrap();
        }
        drop(f);
        let meta = std::fs::metadata(&path).unwrap();
        assert!(meta.len() > TAIL_BYTES);
        let stamp = FileStamp { path: path.clone(), mtime_ms: 0, len: meta.len() };
        let started = parse_ts("2026-12-07T10:00:00.000Z").unwrap();

        let p = ClaudeSource::parse_file(&stamp, None).unwrap();
        assert!(p.saw_turn_start);
        assert_eq!(p.turn_started, started);

        // With a previous parse, the small window is enough: start is carried over.
        let mut prev = p.clone();
        prev.turn_started = started - 1;
        let p2 = ClaudeSource::parse_file(&stamp, Some(&prev)).unwrap();
        assert_eq!(p2.turn_started, started - 1);
    }
}
