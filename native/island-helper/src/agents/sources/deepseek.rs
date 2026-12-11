//! DeepSeek Harness (`~/.dsh`): read-only collector for
//! `~/.dsh/sessions/*/*/session.v4.jsonl.zstd` (concatenated zstd frames)
//! enriched with `~/.dsh/storages/session_projcache/sessions/<id>.json`.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Cursor, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use ruzstd::frame::ReadFrameHeaderError;
use ruzstd::frame_decoder::{BlockDecodingStrategy, FrameDecoder, FrameDecoderError};
use serde_json::Value;

use super::files::{recent_files, FileStamp};
use super::{describe_tool, Source, DONE_TTL_MS, STALE_MS, STALE_TOOL_MS};
use crate::agents::model::{truncate_chars, AgentKind, AgentSession, AgentStatus};

const MAX_TOOL_PENDING: usize = 64;

#[derive(Debug, Clone, PartialEq)]
pub enum Phase {
    Running { tool_pending: bool, waiting: bool },
    Done { at: i64, error: bool },
}

#[derive(Debug, Clone)]
pub struct ParsedDeepSeek {
    pub session_id: String,
    pub title: String,
    pub first_prompt: String,
    pub action: String,
    pub phase: Option<Phase>,
    pub turn_started: i64,
    pub last_activity: i64,
    pub cwd: Option<String>,
    pub model: Option<String>,
    /// File byte offset after the last complete zstd frame decoded.
    pub bytes_offset: u64,
    /// Pending tool call ids -> tool name (bounded).
    pending_tools: Vec<(String, String)>,
    /// Unanswered `approval/asked` ids.
    pending_approvals: HashSet<String>,
    /// Trailing partial line carried across frame chunks.
    partial_line: String,
}

impl ParsedDeepSeek {
    fn new(session_id: String) -> Self {
        Self {
            session_id,
            title: String::new(),
            first_prompt: String::new(),
            action: String::new(),
            phase: None,
            turn_started: 0,
            last_activity: 0,
            cwd: None,
            model: None,
            bytes_offset: 0,
            pending_tools: Vec::new(),
            pending_approvals: HashSet::new(),
            partial_line: String::new(),
        }
    }

    pub fn apply_line(&mut self, line: &str) {
        let Ok(v) = serde_json::from_str::<Value>(line) else { return };
        let ty = v.get("type").and_then(Value::as_str).unwrap_or("");
        let ts = v.get("time").and_then(Value::as_i64).unwrap_or(0);
        if ts > 0 {
            self.last_activity = self.last_activity.max(ts);
        }
        let data = v.get("data").unwrap_or(&Value::Null);

        match ty {
            "session" => {
                if let Some(c) = v.get("cwd").and_then(Value::as_str) {
                    if !c.trim().is_empty() {
                        self.cwd = Some(c.to_string());
                    }
                }
                if self.turn_started == 0 {
                    if let Some(c_at) = v.get("createdAt").and_then(Value::as_i64) {
                        self.turn_started = c_at;
                        self.last_activity = self.last_activity.max(c_at);
                    }
                }
            }
            "session/title" => {
                if let Some(t) = data.get("title").and_then(Value::as_str) {
                    let clean = truncate_chars(t, 48);
                    if !clean.is_empty() {
                        self.title = clean;
                    }
                }
            }
            "model/selection" => {
                let m = data
                    .pointer("/selection/model")
                    .and_then(Value::as_str)
                    .or_else(|| data.get("model").and_then(Value::as_str));
                if let Some(m) = m.filter(|x| !x.trim().is_empty()) {
                    self.model = Some(truncate_chars(m, 64));
                }
            }
            "user/message" if self.first_prompt.is_empty() => {
                if let Some(t) = extract_user_text(data) {
                    self.first_prompt = truncate_chars(&t, 48);
                }
            }
            "turn/start" => {
                if ts > 0 {
                    self.turn_started = ts;
                }
                self.pending_tools.clear();
                self.pending_approvals.clear();
                self.phase = Some(Phase::Running { tool_pending: false, waiting: false });
                self.action = "Thinking".into();
            }
            "step/start" if !matches!(self.phase, Some(Phase::Done { .. })) => {
                let waiting = !self.pending_approvals.is_empty() || self.has_question_pending();
                let tool_pending = !self.pending_tools.is_empty();
                self.phase = Some(Phase::Running { tool_pending, waiting });
                if !waiting && !tool_pending {
                    self.action = "Thinking".into();
                }
            }
            "llm/retry" | "llm/retry-started" if !matches!(self.phase, Some(Phase::Done { .. })) => {
                let retry = data.get("retry").and_then(Value::as_u64);
                let max = data.get("maxRetries").and_then(Value::as_u64);
                self.action = match (retry, max) {
                    (Some(r), Some(m)) => format!("Retrying · {r}/{m}"),
                    _ => "Retrying".into(),
                };
                self.phase = Some(Phase::Running { tool_pending: !self.pending_tools.is_empty(), waiting: false });
            }
            "assistant/message"
                if !matches!(self.phase, Some(Phase::Done { .. }))
                    && self.pending_tools.is_empty()
                    && self.pending_approvals.is_empty() =>
            {
                let has_text = data
                    .pointer("/message/content")
                    .and_then(Value::as_array)
                    .is_some_and(|arr| arr.iter().any(|c| c.get("type").and_then(Value::as_str) == Some("text")));
                self.action = if has_text { "Writing".into() } else { "Thinking".into() };
            }
            "tool/call" => {
                let name = data.get("name").and_then(Value::as_str).unwrap_or("tool");
                let call_id = data.get("callId").and_then(Value::as_str).unwrap_or("");
                let args_val = data
                    .get("arguments")
                    .and_then(Value::as_str)
                    .and_then(|s| serde_json::from_str::<Value>(s).ok())
                    .unwrap_or(Value::Null);
                if !call_id.is_empty() && self.pending_tools.len() < MAX_TOOL_PENDING {
                    self.pending_tools.push((call_id.to_string(), name.to_string()));
                }
                if name == "ask_user_question" {
                    self.phase = Some(Phase::Running { tool_pending: true, waiting: true });
                    self.action = "Waiting for input".into();
                } else {
                    let waiting = !self.pending_approvals.is_empty();
                    self.phase = Some(Phase::Running { tool_pending: true, waiting });
                    if !waiting {
                        self.action = describe_tool(name, &args_val);
                    }
                }
            }
            "tool/result" => {
                let call_id = data
                    .get("callId")
                    .and_then(Value::as_str)
                    .or_else(|| data.pointer("/message/toolCallId").and_then(Value::as_str))
                    .unwrap_or("");
                if !call_id.is_empty() {
                    self.pending_tools.retain(|(id, _)| id != call_id);
                } else {
                    self.pending_tools.pop();
                }
                if !matches!(self.phase, Some(Phase::Done { .. })) {
                    let waiting = !self.pending_approvals.is_empty() || self.has_question_pending();
                    let tool_pending = !self.pending_tools.is_empty();
                    self.phase = Some(Phase::Running { tool_pending, waiting });
                    if !waiting && !tool_pending {
                        self.action = "Thinking".into();
                    }
                }
            }
            "approval/asked" => {
                let id = data.get("id").and_then(Value::as_str).unwrap_or("default");
                self.pending_approvals.insert(id.to_string());
                let tool_name = data.get("toolName").and_then(Value::as_str).unwrap_or("");
                self.phase = Some(Phase::Running { tool_pending: true, waiting: true });
                self.action = if tool_name.is_empty() {
                    "Waiting for approval".into()
                } else {
                    format!("Waiting for approval · {}", truncate_chars(tool_name, 40))
                };
            }
            "approval/decided" => {
                if let Some(id) = data.get("id").and_then(Value::as_str) {
                    self.pending_approvals.remove(id);
                } else {
                    self.pending_approvals.clear();
                }
                if !matches!(self.phase, Some(Phase::Done { .. })) {
                    let waiting = !self.pending_approvals.is_empty() || self.has_question_pending();
                    let tool_pending = !self.pending_tools.is_empty();
                    self.phase = Some(Phase::Running { tool_pending, waiting });
                    if !waiting {
                        self.action = if let Some((_, last_tool)) = self.pending_tools.last() {
                            last_tool.clone()
                        } else {
                            "Thinking".into()
                        };
                    }
                }
            }
            "turn/end" => {
                self.pending_tools.clear();
                self.pending_approvals.clear();
                let kind = data.pointer("/reason/kind").and_then(Value::as_str).unwrap_or("completed");
                let at = if ts > 0 { ts } else { self.last_activity };
                match kind {
                    "completed" | "max-tokens" => {
                        self.phase = Some(Phase::Done { at, error: false });
                        self.action = "Done".into();
                    }
                    "interrupted" => {
                        self.phase = Some(Phase::Done { at, error: true });
                        self.action = "Interrupted".into();
                    }
                    "aborted" => {
                        self.phase = Some(Phase::Done { at, error: true });
                        self.action = "Cancelled".into();
                    }
                    _ => {
                        self.phase = Some(Phase::Done { at, error: true });
                        self.action = "Error".into();
                    }
                }
            }
            _ => {}
        }
    }

    fn has_question_pending(&self) -> bool {
        self.pending_tools.iter().any(|(_, n)| n == "ask_user_question")
    }

    fn feed_text(&mut self, chunk: &str) {
        self.partial_line.push_str(chunk);
        while let Some(pos) = self.partial_line.find('\n') {
            let line = self.partial_line[..pos].trim().to_string();
            self.partial_line.drain(..=pos);
            if !line.is_empty() {
                self.apply_line(&line);
            }
        }
    }

    fn flush_partial(&mut self) {
        let tail = self.partial_line.trim().to_string();
        self.partial_line.clear();
        if !tail.is_empty() {
            self.apply_line(&tail);
        }
    }
}

fn extract_user_text(data: &Value) -> Option<String> {
    if let Some(s) = data.pointer("/message/content").and_then(Value::as_str) {
        let t = s.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    if let Some(arr) = data.pointer("/message/content").and_then(Value::as_array) {
        for item in arr {
            if item.get("type").and_then(Value::as_str) == Some("text") {
                if let Some(t) = item.get("text").and_then(Value::as_str) {
                    let t = t.trim();
                    if !t.is_empty() {
                        return Some(t.to_string());
                    }
                }
            }
        }
    }
    None
}

pub struct DeepSeekSource {
    sessions_root: PathBuf,
    projcache_root: PathBuf,
    cache: HashMap<PathBuf, (i64, u64, Option<ParsedDeepSeek>)>,
}

impl DeepSeekSource {
    pub fn new(dsh_home: &Path) -> Self {
        Self {
            sessions_root: dsh_home.join("sessions"),
            projcache_root: dsh_home.join("storages").join("session_projcache").join("sessions"),
            cache: HashMap::new(),
        }
    }

    pub fn parse_zstd_file(stamp: &FileStamp, prev: Option<&ParsedDeepSeek>) -> Option<ParsedDeepSeek> {
        let session_id = stamp.path.parent().and_then(|p| p.file_name()).and_then(|n| n.to_str())?.to_string();

        // Incremental decode when the file grew since last poll.
        if let Some(old) = prev {
            if stamp.len >= old.bytes_offset && old.bytes_offset > 0 {
                let mut state = old.clone();
                if decode_frames_from(&stamp.path, stamp.len, old.bytes_offset, &mut state).is_ok() {
                    return state.phase.is_some().then_some(state);
                }
            }
        }

        let mut fresh = ParsedDeepSeek::new(session_id);
        decode_frames_from(&stamp.path, stamp.len, 0, &mut fresh).ok()?;
        fresh.phase.as_ref()?;
        Some(fresh)
    }
}

/// Decodes concatenated zstd frames starting at `start_offset`.
/// Stops gracefully if a trailing frame is still being flushed.
fn decode_frames_from(path: &Path, file_len: u64, start_offset: u64, out: &mut ParsedDeepSeek) -> Result<(), String> {
    let mut f = File::open(path).map_err(|e| e.to_string())?;
    if start_offset > 0 {
        f.seek(SeekFrom::Start(start_offset)).map_err(|e| e.to_string())?;
    }
    let mut buf = Vec::with_capacity((file_len.saturating_sub(start_offset)) as usize);
    f.read_to_end(&mut buf).map_err(|e| e.to_string())?;

    let mut cur = Cursor::new(buf.as_slice());
    let mut frame_dec = FrameDecoder::new();
    let mut scratch = vec![0u8; 64 * 1024];
    let mut good_pos = 0u64;

    while cur.position() < buf.len() as u64 {
        let frame_start = cur.position();
        match frame_dec.reset(&mut cur) {
            Ok(()) => {}
            Err(FrameDecoderError::ReadFrameHeaderError(ReadFrameHeaderError::SkipFrame { length, .. })) => {
                let next = cur.position().saturating_add(length as u64);
                if next > buf.len() as u64 {
                    break;
                }
                cur.set_position(next);
                good_pos = next;
                continue;
            }
            Err(_) => {
                // Partial/truncated trailing frame while DSH is still writing.
                cur.set_position(frame_start);
                break;
            }
        }

        let mut frame_bytes = Vec::new();
        let mut frame_ok = true;
        while !frame_dec.is_finished() {
            if frame_dec.decode_blocks(&mut cur, BlockDecodingStrategy::UptoBytes(scratch.len())).is_err() {
                frame_ok = false;
                break;
            }
            while frame_dec.can_collect() > 0 {
                let Ok(n) = frame_dec.read(&mut scratch) else {
                    frame_ok = false;
                    break;
                };
                if n == 0 {
                    break;
                }
                frame_bytes.extend_from_slice(&scratch[..n]);
            }
            if !frame_ok {
                break;
            }
        }
        while frame_ok && frame_dec.can_collect() > 0 {
            let Ok(n) = frame_dec.read(&mut scratch) else {
                frame_ok = false;
                break;
            };
            if n == 0 {
                break;
            }
            frame_bytes.extend_from_slice(&scratch[..n]);
        }

        if !frame_ok {
            cur.set_position(frame_start);
            break;
        }
        good_pos = cur.position();
        out.feed_text(&String::from_utf8_lossy(&frame_bytes));
    }

    out.flush_partial();
    out.bytes_offset = start_offset + good_pos;
    Ok(())
}

impl Source for DeepSeekSource {
    fn kind(&self) -> AgentKind {
        AgentKind::DeepSeek
    }

    fn collect(&mut self, now: i64) -> Result<Vec<AgentSession>, String> {
        let has_sessions = self.sessions_root.exists();
        let has_projcache = self.projcache_root.exists();
        if !has_sessions && !has_projcache {
            return Err(format!("{} not found", self.sessions_root.display()));
        }

        let mut out = Vec::new();
        let mut seen = Vec::new();
        let mut seen_ids = HashSet::new();

        if has_sessions {
            // sessions/<encoded-cwd>/<session-id>/session.v4.jsonl.zstd
            let files = recent_files(&self.sessions_root, 2, "zstd", now - STALE_TOOL_MS, 24);
            for stamp in &files {
                if stamp.path.file_name().and_then(|n| n.to_str()) != Some("session.v4.jsonl.zstd") {
                    continue;
                }
                seen.push(stamp.path.clone());
                let parsed = match self.cache.get(&stamp.path) {
                    Some((m, l, p)) if *m == stamp.mtime_ms && *l == stamp.len => p.clone(),
                    cached => {
                        let prev = cached.and_then(|(_, _, p)| p.as_ref());
                        let p = Self::parse_zstd_file(stamp, prev);
                        self.cache.insert(stamp.path.clone(), (stamp.mtime_ms, stamp.len, p.clone()));
                        p
                    }
                };
                let Some(mut p) = parsed else { continue };
                let projcache_path = self.projcache_root.join(format!("{}.json", p.session_id));
                let proj = read_projcache(&projcache_path);
                if let Some(ref pc) = proj {
                    enrich_from_projcache(&mut p, pc);
                }
                if let Some(s) = evaluate(&p, stamp.mtime_ms, now) {
                    seen_ids.insert(p.session_id.clone());
                    out.push(s);
                }
            }
        }

        // Also check recently modified projcache files for sessions not yet flushed to .zstd.
        if has_projcache {
            let pc_files = recent_files(&self.projcache_root, 0, "json", now - STALE_TOOL_MS, 24);
            for stamp in &pc_files {
                let Some(sid) = stamp.path.file_stem().and_then(|s| s.to_str()) else { continue };
                if seen_ids.contains(sid) {
                    continue;
                }
                if let Some(pc) = read_projcache(&stamp.path) {
                    if let Some(s) = evaluate_projcache_only(sid, &pc, stamp.mtime_ms, now) {
                        out.push(s);
                    }
                }
            }
        }

        self.cache.retain(|k, _| seen.contains(k));
        Ok(out)
    }
}

struct ProjCacheInfo {
    title: Option<String>,
    cwd: Option<String>,
    model: Option<String>,
    open_turn: bool,
    open_step: bool,
    has_pending_calls: bool,
    has_active_question: bool,
    has_retry: bool,
    last_message_time: i64,
    last_prompt_at: i64,
}

fn read_projcache(path: &Path) -> Option<ProjCacheInfo> {
    let raw = std::fs::read_to_string(path).ok()?;
    let v: Value = serde_json::from_str(&raw).ok()?;
    let rows = v.pointer("/record/rows")?;
    let title =
        rows.pointer("/title/val").and_then(Value::as_str).map(|s| truncate_chars(s, 48)).filter(|s| !s.is_empty());
    let cwd = rows
        .pointer("/workingDirectory/val")
        .and_then(Value::as_str)
        .or_else(|| v.pointer("/record/identity/cwd").and_then(Value::as_str))
        .map(str::to_string)
        .filter(|s| !s.trim().is_empty());
    let model = rows
        .pointer("/modelSelection/val/pending/model")
        .and_then(Value::as_str)
        .or_else(|| rows.pointer("/modelSelection/val/lastUsed/model").and_then(Value::as_str))
        .map(|m| truncate_chars(m, 64))
        .filter(|m| !m.is_empty());
    let open_turn = rows.pointer("/turnBoundary/val/openTurnStartSeq").is_some_and(|x| !x.is_null());
    let open_step = rows.pointer("/sessionStats/val/openStep").is_some_and(|x| !x.is_null());
    let has_pending_calls =
        rows.pointer("/sessionStats/val/pendingCalls").and_then(Value::as_object).is_some_and(|m| !m.is_empty());
    let has_active_question =
        rows.pointer("/userQuestions/val/questions/active").and_then(Value::as_array).is_some_and(|a| !a.is_empty());
    let has_retry = rows.pointer("/llmRetry/val").and_then(Value::as_object).is_some_and(|m| !m.is_empty());
    let last_message_time = rows.pointer("/timeContext/val/lastMessageTime").and_then(Value::as_i64).unwrap_or(0);
    let last_prompt_at = rows.pointer("/sessionListMetadata/val/lastPromptAt").and_then(Value::as_i64).unwrap_or(0);

    Some(ProjCacheInfo {
        title,
        cwd,
        model,
        open_turn,
        open_step,
        has_pending_calls,
        has_active_question,
        has_retry,
        last_message_time,
        last_prompt_at,
    })
}

fn enrich_from_projcache(p: &mut ParsedDeepSeek, pc: &ProjCacheInfo) {
    if p.title.is_empty() {
        if let Some(t) = &pc.title {
            p.title = t.clone();
        }
    }
    if p.cwd.is_none() {
        p.cwd = pc.cwd.clone();
    }
    if p.model.is_none() {
        p.model = pc.model.clone();
    }
    if matches!(p.phase, Some(Phase::Running { .. })) && pc.has_active_question {
        p.phase = Some(Phase::Running { tool_pending: true, waiting: true });
        p.action = "Waiting for input".into();
    }
}

fn evaluate_projcache_only(sid: &str, pc: &ProjCacheInfo, mtime_ms: i64, now: i64) -> Option<AgentSession> {
    if !pc.open_turn && !pc.open_step && !pc.has_active_question {
        return None;
    }
    let last = pc.last_message_time.max(pc.last_prompt_at);
    if last == 0 {
        return None;
    }
    let last = last.max(mtime_ms);
    let stale = if pc.has_pending_calls || pc.has_active_question { STALE_TOOL_MS } else { STALE_MS };
    if now - last > stale {
        return None;
    }
    let mut s = AgentSession::new(AgentKind::DeepSeek, sid, "projcache");
    s.title = pc
        .title
        .clone()
        .or_else(|| pc.cwd.as_deref().and_then(|c| c.rsplit(['/', '\\']).next()).map(|f| truncate_chars(f, 48)))
        .unwrap_or_else(|| "DeepSeek Harness".into());
    s.cwd = pc.cwd.clone();
    s.model = pc.model.clone();
    s.started_at = if pc.last_prompt_at > 0 { pc.last_prompt_at } else { last };
    s.updated_at = last;
    if pc.has_active_question {
        s.status = AgentStatus::Waiting;
        s.action = "Waiting for input".into();
    } else if pc.has_retry {
        s.status = AgentStatus::Running;
        s.action = "Retrying".into();
    } else {
        s.status = AgentStatus::Running;
        s.action = "Thinking".into();
    }
    Some(s)
}

pub fn evaluate(p: &ParsedDeepSeek, mtime_ms: i64, now: i64) -> Option<AgentSession> {
    let phase = p.phase.as_ref()?;
    let last = p.last_activity.max(mtime_ms);
    let mut s = AgentSession::new(AgentKind::DeepSeek, &p.session_id, "zstd");
    s.title = if !p.title.is_empty() {
        p.title.clone()
    } else if !p.first_prompt.is_empty() {
        p.first_prompt.clone()
    } else {
        p.cwd
            .as_deref()
            .and_then(|c| c.rsplit(['/', '\\']).next())
            .filter(|f| !f.trim().is_empty())
            .map(|f| truncate_chars(f, 48))
            .unwrap_or_else(|| "DeepSeek Harness".into())
    };
    s.action = p.action.clone();
    s.started_at = if p.turn_started > 0 { p.turn_started } else { last };
    s.updated_at = last;
    s.cwd = p.cwd.clone();
    s.model = p.model.clone();

    match *phase {
        Phase::Running { tool_pending, waiting } => {
            let stale = if tool_pending || waiting { STALE_TOOL_MS } else { STALE_MS };
            if now - last > stale {
                return None;
            }
            s.status = if waiting { AgentStatus::Waiting } else { AgentStatus::Running };
        }
        Phase::Done { at, error } => {
            if now - at > DONE_TTL_MS {
                return None;
            }
            s.status = if error { AgentStatus::Error } else { AgentStatus::Done };
            s.finished_at = Some(at);
        }
    }
    Some(s)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents::timeutil::now_ms;

    /// Wraps UTF-8 bytes as one valid uncompressed Zstandard frame (RFC 8878).
    fn zstd_raw_frame(payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(9 + payload.len());
        out.extend_from_slice(&[0x28, 0xB5, 0x2F, 0xFD]); // magic
        out.push(0x00); // FHD: no FCS, single_segment = 0
        out.push(0x00); // window descriptor
        let header = ((payload.len() as u32) << 3) | 1; // last=1, type=0 (raw)
        out.extend_from_slice(&header.to_le_bytes()[..3]);
        out.extend_from_slice(payload);
        out
    }

    #[test]
    fn concatenated_frames_and_incremental_append() {
        let dir = tempfile::tempdir().unwrap();
        let sess_dir = dir.path().join("sessions").join("--D-deepseek--").join("session-1");
        std::fs::create_dir_all(&sess_dir).unwrap();
        let zpath = sess_dir.join("session.v4.jsonl.zstd");
        let now = now_ms();

        let f1 = format!(
            "{{\"type\":\"session\",\"id\":\"session-1\",\"createdAt\":{},\"cwd\":\"D:\\\\deepseek\"}}\n\
             {{\"type\":\"session/title\",\"seq\":1,\"time\":{},\"data\":{{\"title\":\"Fix sandbox\"}}}}\n\
             {{\"type\":\"model/selection\",\"seq\":2,\"time\":{},\"data\":{{\"selection\":{{\"model\":\"deepseek-flash\"}}}}}}\n\
             {{\"type\":\"turn/start\",\"seq\":3,\"time\":{},\"data\":{{\"turn\":1}}}}\n",
            now - 10_000,
            now - 9_000,
            now - 8_500,
            now - 8_000
        );
        let f2 = format!(
            "{{\"type\":\"tool/call\",\"seq\":4,\"time\":{},\"data\":{{\"callId\":\"c1\",\"name\":\"pwsh\",\"arguments\":\"{{\\\"command\\\":\\\"cargo test\\\",\\\"description\\\":\\\"Run tests\\\"}}\"}}}}\n",
            now - 3_000
        );

        let mut bytes = zstd_raw_frame(f1.as_bytes());
        bytes.extend_from_slice(&zstd_raw_frame(f2.as_bytes()));
        std::fs::write(&zpath, &bytes).unwrap();

        let stamp1 = FileStamp { path: zpath.clone(), mtime_ms: now - 3_000, len: bytes.len() as u64 };
        let p1 = DeepSeekSource::parse_zstd_file(&stamp1, None).unwrap();
        assert_eq!(p1.bytes_offset, bytes.len() as u64);
        assert_eq!(p1.title, "Fix sandbox");
        assert_eq!(p1.action, "pwsh · Run tests");
        assert_eq!(p1.model.as_deref(), Some("deepseek-flash"));
        assert_eq!(p1.phase, Some(Phase::Running { tool_pending: true, waiting: false }));

        // Append approval request in a 3rd frame; incremental parse picks it up.
        let f3 = format!(
            "{{\"type\":\"approval/asked\",\"seq\":5,\"time\":{},\"data\":{{\"id\":\"a1\",\"toolName\":\"pwsh\",\"callId\":\"c1\"}}}}\n",
            now - 1_000
        );
        bytes.extend_from_slice(&zstd_raw_frame(f3.as_bytes()));
        std::fs::write(&zpath, &bytes).unwrap();

        let stamp2 = FileStamp { path: zpath.clone(), mtime_ms: now - 1_000, len: bytes.len() as u64 };
        let p2 = DeepSeekSource::parse_zstd_file(&stamp2, Some(&p1)).unwrap();
        let s2 = evaluate(&p2, stamp2.mtime_ms, now).unwrap();
        assert_eq!(s2.id, "deepseek:session-1");
        assert_eq!(s2.status, AgentStatus::Waiting);
        assert_eq!(s2.action, "Waiting for approval · pwsh");
    }

    #[test]
    fn turn_end_variants_and_question() {
        let now = 1_000_000;
        let mut p = ParsedDeepSeek::new("s1".into());
        p.apply_line(&format!(r#"{{"type":"turn/start","time":{},"data":{{"turn":1}}}}"#, now - 5_000));
        p.apply_line(&format!(r#"{{"type":"llm/retry","time":{},"data":{{"retry":2,"maxRetries":5}}}}"#, now - 4_000));
        assert_eq!(p.action, "Retrying · 2/5");

        p.apply_line(&format!(r#"{{"type":"tool/call","time":{},"data":{{"callId":"q1","name":"ask_user_question","arguments":"{{}}"}}}}"#, now - 3_000));
        let s_wait = evaluate(&p, now - 3_000, now).unwrap();
        assert_eq!(s_wait.status, AgentStatus::Waiting);
        assert_eq!(s_wait.action, "Waiting for input");

        p.apply_line(&format!(
            r#"{{"type":"turn/end","time":{},"data":{{"reason":{{"kind":"error"}}}}}}"#,
            now - 1_000
        ));
        let s_err = evaluate(&p, now - 1_000, now).unwrap();
        assert_eq!(s_err.status, AgentStatus::Error);
        assert_eq!(s_err.action, "Error");
        assert!(evaluate(&p, now - 1_000, now + DONE_TTL_MS + 1).is_none());
    }

    #[test]
    fn collect_reads_zstd_and_projcache() {
        let dir = tempfile::tempdir().unwrap();
        let sess_dir = dir.path().join("sessions").join("--D-proj--").join("session-abc");
        let pc_dir = dir.path().join("storages").join("session_projcache").join("sessions");
        std::fs::create_dir_all(&sess_dir).unwrap();
        std::fs::create_dir_all(&pc_dir).unwrap();
        let now = now_ms();

        let zdata = format!("{{\"type\":\"turn/start\",\"time\":{},\"data\":{{\"turn\":1}}}}\n", now - 5_000);
        std::fs::write(sess_dir.join("session.v4.jsonl.zstd"), zstd_raw_frame(zdata.as_bytes())).unwrap();
        std::fs::write(
            pc_dir.join("session-abc.json"),
            r#"{"record":{"identity":{"cwd":"D:\\proj"},"rows":{"title":{"val":"Cached title"},"modelSelection":{"val":{"lastUsed":{"model":"deepseek-v4"}}},"userQuestions":{"val":{"questions":{"active":[{"id":"q1"}]}}}}}}"#,
        ).unwrap();

        let mut src = DeepSeekSource::new(dir.path());
        let got = src.collect(now).unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].id, "deepseek:session-abc");
        assert_eq!(got[0].title, "Cached title");
        assert_eq!(got[0].model.as_deref(), Some("deepseek-v4"));
        assert_eq!(got[0].status, AgentStatus::Waiting);
        assert_eq!(got[0].action, "Waiting for input");
    }
}
