//! ZCode (CLI + Desktop): read-only queries against
//! `~/.zcode/cli/db/db.sqlite` and `~/.zcode/v2/tasks-index.sqlite`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;

use super::sqlite::open_read_only;
use super::{describe_tool, Source, DONE_TTL_MS, STALE_MS, STALE_TOOL_MS};
use crate::agents::model::{truncate_chars, AgentKind, AgentSession, AgentStatus};

const ACTIVE_V2: &str =
    "'running','in_progress','queued','starting','waiting','waiting_for_user','permission','approval'";

pub struct ZCodeSource {
    cli_db: PathBuf,
    v2_db: PathBuf,
}

impl ZCodeSource {
    pub fn new(zcode_home: &Path) -> Self {
        Self {
            cli_db: zcode_home.join("cli").join("db").join("db.sqlite"),
            v2_db: zcode_home.join("v2").join("tasks-index.sqlite"),
        }
    }
}

impl Source for ZCodeSource {
    fn kind(&self) -> AgentKind {
        AgentKind::ZCode
    }

    fn collect(&mut self, now: i64) -> Result<Vec<AgentSession>, String> {
        let mut by_id: HashMap<String, AgentSession> = HashMap::new();
        let mut errors = Vec::new();
        let mut any_ok = false;

        match open_read_only(&self.cli_db).and_then(|c| query_cli(&c, now)) {
            Ok(v) => {
                any_ok = true;
                for s in v {
                    by_id.insert(s.id.clone(), s);
                }
            }
            Err(e) => errors.push(e),
        }

        match open_read_only(&self.v2_db).and_then(|c| query_v2(&c, now)) {
            Ok(v) => {
                any_ok = true;
                for mut s in v {
                    match by_id.get_mut(&s.id) {
                        Some(existing) => {
                            let is_fallback_title = existing.title == "ZCode"
                                || existing.title.is_empty()
                                || existing.cwd.as_deref().is_some_and(|c| existing.title == folder_fallback(c));
                            if is_fallback_title && !s.title.is_empty() && s.title != "ZCode" {
                                existing.title = s.title.clone();
                            }
                            if s.updated_at > existing.updated_at + 5_000 {
                                if s.action == "Running" && existing.status == AgentStatus::Running {
                                    s.action = existing.action.clone();
                                }
                                *existing = s;
                            }
                        }
                        None => {
                            by_id.insert(s.id.clone(), s);
                        }
                    }
                }
            }
            Err(e) => errors.push(e),
        }

        if any_ok {
            Ok(by_id.into_values().collect())
        } else {
            Err(errors.join("; "))
        }
    }
}

fn table_exists(conn: &Connection, name: &str) -> bool {
    conn.query_row("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1", [name], |_| Ok(())).is_ok()
}

fn clean_model(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let short = trimmed.rsplit('/').next().unwrap_or(trimmed).trim();
    if short.is_empty() {
        None
    } else {
        Some(truncate_chars(short, 64))
    }
}

fn is_default_title(t: &str) -> bool {
    let t = t.trim();
    t.is_empty() || t.eq_ignore_ascii_case("untitled session") || t.eq_ignore_ascii_case("new session")
}

/// Queries `~/.zcode/cli/db/db.sqlite` (`session`, `message`, `part`).
pub fn query_cli(conn: &Connection, now: i64) -> Result<Vec<AgentSession>, String> {
    if !table_exists(conn, "session") || !table_exists(conn, "message") {
        return Ok(Vec::new());
    }
    let cutoff = now - STALE_TOOL_MS;
    let mut stmt = conn
        .prepare(
            "SELECT id, title, directory, time_created, time_updated
             FROM session
             WHERE time_archived IS NULL AND time_updated >= ?1
             ORDER BY time_updated DESC
             LIMIT 24",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![cutoff], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1).unwrap_or_default(),
                r.get::<_, String>(2).unwrap_or_default(),
                r.get::<_, i64>(3).unwrap_or(0),
                r.get::<_, i64>(4).unwrap_or(0),
            ))
        })
        .map_err(|e| e.to_string())?
        .flatten()
        .collect::<Vec<_>>();

    let has_part = table_exists(conn, "part");
    let mut out = Vec::new();
    for (sid, raw_title, dir, created_at, updated_at) in rows {
        if let Some(s) = evaluate_cli_session(conn, has_part, &sid, &raw_title, &dir, created_at, updated_at, now) {
            out.push(s);
        }
    }
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
fn evaluate_cli_session(
    conn: &Connection,
    has_part: bool,
    sid: &str,
    raw_title: &str,
    dir: &str,
    created_at: i64,
    session_updated: i64,
    now: i64,
) -> Option<AgentSession> {
    let mut msg_stmt = conn
        .prepare(
            "SELECT id, time_created, time_updated, data
             FROM message
             WHERE session_id = ?1
             ORDER BY time_created DESC, COALESCE(sequence, 0) DESC
             LIMIT 16",
        )
        .ok()?;
    let msgs: Vec<(String, i64, i64, String)> =
        msg_stmt.query_map([sid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).ok()?.flatten().collect();
    if msgs.is_empty() {
        return None;
    }

    let mut latest_asst: Option<(String, i64, i64, Value)> = None;
    let mut latest_user: Option<(String, i64, Value)> = None;
    let mut latest_role: Option<String> = None;
    for (mid, mc, mu, raw) in &msgs {
        let Ok(v) = serde_json::from_str::<Value>(raw) else { continue };
        let role = v.get("role").and_then(Value::as_str).unwrap_or("");
        if latest_role.is_none() && !role.is_empty() {
            latest_role = Some(role.to_string());
        }
        if role == "assistant" && latest_asst.is_none() {
            latest_asst = Some((mid.clone(), *mc, *mu, v));
        } else if role == "user" && latest_user.is_none() {
            latest_user = Some((mid.clone(), *mc, v));
        }
        if latest_asst.is_some() && latest_user.is_some() {
            break;
        }
    }

    let turn_started = latest_user
        .as_ref()
        .and_then(|(_, mc, v)| v.pointer("/time/created").and_then(Value::as_i64).or(Some(*mc)))
        .unwrap_or(created_at);

    let mut s = AgentSession::new(AgentKind::ZCode, sid, "sqlite");
    s.started_at = if turn_started > 0 { turn_started } else { session_updated };
    s.updated_at = session_updated;
    s.cwd = (!dir.trim().is_empty()).then(|| dir.to_string());

    // Extract title: explicit session title -> first user text -> folder -> "ZCode".
    let title_str = if !is_default_title(raw_title) {
        truncate_chars(raw_title, 48)
    } else if has_part {
        first_user_prompt(conn, sid)
            .map(|p| truncate_chars(&p, 48))
            .filter(|p| !p.is_empty())
            .unwrap_or_else(|| folder_fallback(dir))
    } else {
        folder_fallback(dir)
    };
    s.title = title_str;

    // Extract model from assistant or user message.
    s.model = latest_asst
        .as_ref()
        .and_then(|(_, _, _, v)| v.get("modelID").and_then(Value::as_str))
        .and_then(clean_model)
        .or_else(|| {
            latest_user
                .as_ref()
                .and_then(|(_, _, v)| v.pointer("/model/modelID").and_then(Value::as_str))
                .and_then(clean_model)
        });

    // Latest message is a user prompt with no assistant message after it yet.
    if latest_role.as_deref() == Some("user") {
        let user_ts = latest_user.as_ref().map(|(_, mc, _)| *mc).unwrap_or(session_updated);
        let last = session_updated.max(user_ts);
        if now - last > STALE_MS {
            return None;
        }
        s.updated_at = last;
        s.status = AgentStatus::Running;
        s.action = "Thinking".into();
        return Some(s);
    }

    let (asst_id, _, asst_updated, asst_val) = latest_asst?;

    if let Some(err) = asst_val.get("error").filter(|v| !v.is_null()) {
        let at =
            asst_val.pointer("/time/completed").and_then(Value::as_i64).unwrap_or(asst_updated.max(session_updated));
        if now - at > DONE_TTL_MS {
            return None;
        }
        let reason = err
            .pointer("/data/attribution/reason")
            .and_then(Value::as_str)
            .or_else(|| err.pointer("/data/code").and_then(Value::as_str))
            .unwrap_or("");
        s.status = AgentStatus::Error;
        s.finished_at = Some(at);
        s.updated_at = at;
        s.action =
            if reason.contains("cancel") || reason.contains("abort") { "Interrupted".into() } else { "Error".into() };
        return Some(s);
    }

    let completed = asst_val.pointer("/time/completed").and_then(Value::as_i64);
    let finish = asst_val.get("finish").and_then(Value::as_str).unwrap_or("");
    if let Some(at) = completed {
        // `finish == "tool-calls"` means another assistant step should follow immediately;
        // if nothing followed within STALE_MS, drop it rather than keeping it stuck running.
        if finish == "tool-calls" {
            let last = session_updated.max(at);
            if now - last > STALE_MS {
                return None;
            }
            s.updated_at = last;
            s.status = AgentStatus::Running;
            s.action = "Thinking".into();
            return Some(s);
        }
        if now - at > DONE_TTL_MS {
            return None;
        }
        s.status = AgentStatus::Done;
        s.finished_at = Some(at);
        s.updated_at = at;
        s.action = "Done".into();
        return Some(s);
    }

    // Active assistant message (no `time.completed` yet). Inspect latest part.
    let part = if has_part { latest_part(conn, &asst_id) } else { None };
    let mut tool_pending = false;
    let mut waiting = false;
    let mut action = String::from("Thinking");
    let mut part_ts = asst_updated;

    if let Some((pv, pu)) = part {
        part_ts = part_ts.max(pu);
        match pv.get("type").and_then(Value::as_str).unwrap_or("") {
            "tool" => {
                let tool_name = pv.get("tool").and_then(Value::as_str).unwrap_or("Tool");
                let state_status = pv.pointer("/state/status").and_then(Value::as_str).unwrap_or("running");
                let input = pv.pointer("/state/input").unwrap_or(&Value::Null);
                let is_active_tool = matches!(state_status, "running" | "pending");
                if is_active_tool && is_waiting_tool(tool_name) {
                    waiting = true;
                    tool_pending = true;
                    action = "Waiting for input".into();
                } else if is_active_tool {
                    tool_pending = true;
                    action = describe_tool(tool_name, input);
                } else {
                    action = "Thinking".into();
                }
            }
            "text" => action = "Writing".into(),
            "reasoning" | "step-start" => action = "Thinking".into(),
            "step-finish" => {
                if pv.get("reason").and_then(Value::as_str) == Some("stop") {
                    if now - part_ts > DONE_TTL_MS {
                        return None;
                    }
                    s.status = AgentStatus::Done;
                    s.finished_at = Some(part_ts);
                    s.updated_at = part_ts;
                    s.action = "Done".into();
                    return Some(s);
                }
                action = "Thinking".into();
            }
            _ => {}
        }
    }

    let last = session_updated.max(part_ts);
    let stale = if tool_pending || waiting { STALE_TOOL_MS } else { STALE_MS };
    if now - last > stale {
        return None;
    }
    s.updated_at = last;
    s.status = if waiting { AgentStatus::Waiting } else { AgentStatus::Running };
    s.action = action;
    Some(s)
}

fn is_waiting_tool(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.contains("question") || lower.contains("ask_user") || lower.contains("permission")
}

fn folder_fallback(dir: &str) -> String {
    let folder = dir.rsplit(['/', '\\']).next().unwrap_or("").trim();
    if folder.is_empty() {
        "ZCode".into()
    } else {
        truncate_chars(folder, 48)
    }
}

fn latest_part(conn: &Connection, message_id: &str) -> Option<(Value, i64)> {
    conn.query_row(
        "SELECT data, time_updated FROM part WHERE message_id = ?1 ORDER BY COALESCE(sequence, 0) DESC, time_created DESC LIMIT 1",
        [message_id],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1).unwrap_or(0))),
    )
    .optional()
    .ok()
    .flatten()
    .and_then(|(raw, ts)| serde_json::from_str::<Value>(&raw).ok().map(|v| (v, ts)))
}

fn first_user_prompt(conn: &Connection, sid: &str) -> Option<String> {
    let mut stmt = conn
        .prepare(
            "SELECT p.data
             FROM message m
             JOIN part p ON p.message_id = m.id
             WHERE m.session_id = ?1
               AND json_extract(m.data, '$.role') = 'user'
             ORDER BY m.time_created ASC, COALESCE(p.sequence, 0) ASC
             LIMIT 12",
        )
        .ok()?;
    let rows = stmt.query_map([sid], |r| r.get::<_, String>(0)).ok()?.flatten();
    for raw in rows {
        let Ok(v) = serde_json::from_str::<Value>(&raw) else { continue };
        if v.get("type").and_then(Value::as_str) != Some("text") {
            continue;
        }
        let Some(text) = v.get("text").and_then(Value::as_str) else { continue };
        let t = text.trim();
        if !t.is_empty() && !t.starts_with("The TodoWrite tool") {
            return Some(t.to_string());
        }
    }
    None
}

/// Queries `~/.zcode/v2/tasks-index.sqlite` (`tasks` table).
pub fn query_v2(conn: &Connection, now: i64) -> Result<Vec<AgentSession>, String> {
    if !table_exists(conn, "tasks") {
        return Ok(Vec::new());
    }
    let done_cutoff = now - DONE_TTL_MS;
    let sql = format!(
        "SELECT task_id, title, task_status, model, workspace_path, created_at, updated_at
         FROM tasks
         WHERE deleted = 0 AND archived = 0
           AND (lower(COALESCE(task_status, '')) IN ({ACTIVE_V2})
                OR updated_at >= ?1)
         ORDER BY updated_at DESC
         LIMIT 32"
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![done_cutoff], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1).unwrap_or_default(),
                r.get::<_, Option<String>>(2).ok().flatten().unwrap_or_default(),
                r.get::<_, Option<String>>(3).ok().flatten().unwrap_or_default(),
                r.get::<_, String>(4).unwrap_or_default(),
                r.get::<_, i64>(5).unwrap_or(0),
                r.get::<_, i64>(6).unwrap_or(0),
            ))
        })
        .map_err(|e| e.to_string())?
        .flatten()
        .collect::<Vec<_>>();

    let mut out = Vec::new();
    for (task_id, title, status, model, workspace, created_at, updated_at) in rows {
        let lower = status.trim().to_ascii_lowercase();
        let mut s = AgentSession::new(AgentKind::ZCode, &task_id, "sqlite");
        s.title = if is_default_title(&title) { folder_fallback(&workspace) } else { truncate_chars(&title, 48) };
        s.started_at = if created_at > 0 { created_at } else { updated_at };
        s.updated_at = updated_at;
        s.cwd = (!workspace.trim().is_empty()).then_some(workspace);
        s.model = clean_model(&model);

        match lower.as_str() {
            "running" | "in_progress" | "queued" | "starting" => {
                if now - updated_at > STALE_TOOL_MS {
                    continue;
                }
                s.status = AgentStatus::Running;
                s.action = if lower == "queued" || lower == "starting" { lower } else { "Running".into() };
            }
            "waiting" | "waiting_for_user" | "permission" | "approval" => {
                if now - updated_at > STALE_TOOL_MS {
                    continue;
                }
                s.status = AgentStatus::Waiting;
                s.action = if lower == "permission" || lower == "approval" {
                    "Waiting for approval".into()
                } else {
                    "Waiting for input".into()
                };
            }
            "failed" | "error" => {
                if now - updated_at > DONE_TTL_MS {
                    continue;
                }
                s.status = AgentStatus::Error;
                s.finished_at = Some(updated_at);
                s.action = "Error".into();
            }
            "cancelled" | "interrupted" | "aborted" => {
                if now - updated_at > DONE_TTL_MS {
                    continue;
                }
                s.status = AgentStatus::Error;
                s.finished_at = Some(updated_at);
                s.action = "Interrupted".into();
            }
            _ => {
                if now - updated_at > DONE_TTL_MS {
                    continue;
                }
                s.status = AgentStatus::Done;
                s.finished_at = Some(updated_at);
                s.action = "Done".into();
            }
        }
        out.push(s);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents::timeutil::now_ms;

    const CLI_SCHEMA: &str = "
        CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT NOT NULL, directory TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, time_archived INTEGER);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL, sequence INTEGER);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL, sequence INTEGER);
    ";

    const V2_SCHEMA: &str = "
        CREATE TABLE tasks (
            workspace_key TEXT NOT NULL,
            workspace_path TEXT NOT NULL,
            task_id TEXT NOT NULL,
            title TEXT NOT NULL DEFAULT '',
            task_status TEXT,
            model TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            archived INTEGER NOT NULL DEFAULT 0,
            deleted INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (workspace_key, task_id)
        );
    ";

    #[test]
    fn cli_running_tool_waiting_done_and_error() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("db.sqlite");
        let now = now_ms();
        {
            let c = Connection::open(&p).unwrap();
            c.execute_batch(CLI_SCHEMA).unwrap();

            // 1. Running Bash tool with Untitled session -> falls back to first user prompt.
            c.execute(
                "INSERT INTO session VALUES ('s1', 'Untitled session', 'D:\\\\proj', ?1, ?2, NULL)",
                params![now - 30_000, now - 1_000],
            )
            .unwrap();
            c.execute("INSERT INTO message VALUES ('m1u', 's1', ?1, ?1, '{\"role\":\"user\",\"time\":{\"created\":'||?1||'},\"model\":{\"modelID\":\"GLM-5.3\"}}', 0)", params![now - 20_000]).unwrap();
            c.execute("INSERT INTO part VALUES ('p1u', 'm1u', 's1', ?1, ?1, '{\"type\":\"text\",\"text\":\"Implement Huffman compressor\"}', 0)", params![now - 20_000]).unwrap();
            c.execute("INSERT INTO message VALUES ('m1a', 's1', ?1, ?2, '{\"role\":\"assistant\",\"modelID\":\"GLM-5.3\",\"time\":{\"created\":'||?1||'}}', 1)", params![now - 19_000, now - 1_000]).unwrap();
            c.execute("INSERT INTO part VALUES ('p1a', 'm1a', 's1', ?1, ?2, '{\"type\":\"tool\",\"tool\":\"Bash\",\"state\":{\"status\":\"running\",\"input\":{\"command\":\"cargo test\"}}}', 0)", params![now - 2_000, now - 1_000]).unwrap();

            // 2. Waiting on ask_user question tool.
            c.execute(
                "INSERT INTO session VALUES ('s2', 'Ask user', 'D:\\\\proj', ?1, ?2, NULL)",
                params![now - 15_000, now - 2_000],
            )
            .unwrap();
            c.execute("INSERT INTO message VALUES ('m2a', 's2', ?1, ?2, '{\"role\":\"assistant\",\"modelID\":\"GLM-5.3\",\"time\":{\"created\":'||?1||'}}', 0)", params![now - 10_000, now - 2_000]).unwrap();
            c.execute("INSERT INTO part VALUES ('p2a', 'm2a', 's2', ?1, ?2, '{\"type\":\"tool\",\"tool\":\"question\",\"state\":{\"status\":\"running\",\"input\":{}}}', 0)", params![now - 3_000, now - 2_000]).unwrap();

            // 3. Cancelled error within TTL.
            c.execute(
                "INSERT INTO session VALUES ('s3', 'Cancelled task', 'D:\\\\proj', ?1, ?2, NULL)",
                params![now - 40_000, now - 5_000],
            )
            .unwrap();
            c.execute(
                "INSERT INTO message VALUES ('m3a', 's3', ?1, ?2, ?3, 0)",
                params![
                    now - 20_000,
                    now - 5_000,
                    format!(r#"{{"role":"assistant","time":{{"created":{},"completed":{}}},"error":{{"name":"CancelError","data":{{"attribution":{{"reason":"cancelled"}}}}}}}}"#, now - 20_000, now - 5_000)
                ],
            ).unwrap();

            // 4. Completed within TTL.
            c.execute(
                "INSERT INTO session VALUES ('s4', 'Done task', 'D:\\\\proj', ?1, ?2, NULL)",
                params![now - 50_000, now - 10_000],
            )
            .unwrap();
            c.execute(
                "INSERT INTO message VALUES ('m4a', 's4', ?1, ?2, ?3, 0)",
                params![
                    now - 30_000,
                    now - 10_000,
                    format!(
                        r#"{{"role":"assistant","finish":"stop","time":{{"created":{},"completed":{}}}}}"#,
                        now - 30_000,
                        now - 10_000
                    )
                ],
            )
            .unwrap();
        }

        let conn = open_read_only(&p).unwrap();
        let mut got = query_cli(&conn, now).unwrap();
        got.sort_by(|a, b| a.id.cmp(&b.id));
        assert_eq!(got.len(), 4);
        assert_eq!(got[0].id, "zcode:s1");
        assert_eq!(got[0].title, "Implement Huffman compressor");
        assert_eq!(got[0].action, "Bash · cargo test");
        assert_eq!(got[0].status, AgentStatus::Running);
        assert_eq!(got[0].model.as_deref(), Some("GLM-5.3"));

        assert_eq!(got[1].id, "zcode:s2");
        assert_eq!(got[1].status, AgentStatus::Waiting);
        assert_eq!(got[1].action, "Waiting for input");

        assert_eq!(got[2].id, "zcode:s3");
        assert_eq!(got[2].status, AgentStatus::Error);
        assert_eq!(got[2].action, "Interrupted");

        assert_eq!(got[3].id, "zcode:s4");
        assert_eq!(got[3].status, AgentStatus::Done);
    }

    #[test]
    fn source_merges_cli_and_v2_and_filters_stale() {
        let dir = tempfile::tempdir().unwrap();
        let cli_dir = dir.path().join("cli").join("db");
        let v2_dir = dir.path().join("v2");
        std::fs::create_dir_all(&cli_dir).unwrap();
        std::fs::create_dir_all(&v2_dir).unwrap();
        let now = now_ms();

        {
            let c = Connection::open(cli_dir.join("db.sqlite")).unwrap();
            c.execute_batch(CLI_SCHEMA).unwrap();
            c.execute(
                "INSERT INTO session VALUES ('s1', 'Untitled session', 'D:\\\\proj', ?1, ?2, NULL)",
                params![now - 10_000, now - 1_000],
            )
            .unwrap();
            c.execute("INSERT INTO message VALUES ('m1', 's1', ?1, ?2, '{\"role\":\"assistant\",\"time\":{\"created\":'||?1||'}}', 0)", params![now - 9_000, now - 1_000]).unwrap();
            c.execute("INSERT INTO part VALUES ('p1', 'm1', 's1', ?1, ?2, '{\"type\":\"tool\",\"tool\":\"Edit\",\"state\":{\"status\":\"running\",\"input\":{\"file_path\":\"src/main.rs\"}}}', 0)", params![now - 2_000, now - 1_000]).unwrap();
        }
        {
            let c = Connection::open(v2_dir.join("tasks-index.sqlite")).unwrap();
            c.execute_batch(V2_SCHEMA).unwrap();
            c.execute("INSERT INTO tasks VALUES ('D:\\\\proj', 'D:\\\\proj', 's1', 'Fix parser', 'running', 'builtin:bigmodel/GLM-5.3', ?1, ?2, 0, 0)", params![now - 10_000, now - 1_000]).unwrap();
            c.execute("INSERT INTO tasks VALUES ('D:\\\\proj', 'D:\\\\proj', 's_wait', 'Confirm deploy', 'waiting', 'builtin:bigmodel/GLM-5.3', ?1, ?2, 0, 0)", params![now - 20_000, now - 3_000]).unwrap();
            c.execute("INSERT INTO tasks VALUES ('D:\\\\proj', 'D:\\\\proj', 's_stale', 'Old crash', 'running', 'GLM-5.3', ?1, ?2, 0, 0)", params![now - STALE_TOOL_MS - 5000, now - STALE_TOOL_MS - 1000]).unwrap();
        }

        let mut src = ZCodeSource::new(dir.path());
        let mut got = src.collect(now).unwrap();
        got.sort_by(|a, b| a.id.cmp(&b.id));
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].id, "zcode:s1");
        assert_eq!(got[0].title, "Fix parser");
        assert_eq!(got[0].action, "Edit · main.rs");
        assert_eq!(got[1].id, "zcode:s_wait");
        assert_eq!(got[1].status, AgentStatus::Waiting);
        assert_eq!(got[1].model.as_deref(), Some("GLM-5.3"));
    }
}
