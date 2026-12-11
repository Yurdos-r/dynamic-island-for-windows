//! T3 Code: read-only queries against `~/.t3/userdata/statev2.sqlite`.

use std::path::PathBuf;

use rusqlite::{params, Connection, OptionalExtension};

use super::sqlite::open_read_only;
use super::{Source, DONE_TTL_MS};
use crate::agents::model::{truncate_chars, AgentKind, AgentSession, AgentStatus};
use crate::agents::timeutil::parse_ts;

const ACTIVE: &str = "'queued','preparing','starting','running','waiting'";

pub struct T3Source {
    db: PathBuf,
}

impl T3Source {
    pub fn new(t3_home: PathBuf) -> Self {
        Self { db: t3_home.join("userdata").join("statev2.sqlite") }
    }
}

impl Source for T3Source {
    fn kind(&self) -> AgentKind {
        AgentKind::T3
    }

    fn collect(&mut self, now: i64) -> Result<Vec<AgentSession>, String> {
        let conn = open_read_only(&self.db)?;
        query(&conn, now)
    }
}

fn iso(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms).unwrap_or_default().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

pub fn query(conn: &Connection, now: i64) -> Result<Vec<AgentSession>, String> {
    let has_runtime = table_exists(conn, "provider_session_runtime");
    let runtime_cols = if has_runtime { "s.status, s.provider_name" } else { "NULL, NULL" };
    let runtime_join =
        if has_runtime { "LEFT JOIN provider_session_runtime s ON s.thread_id = r.thread_id" } else { "" };
    let sql = format!(
        "SELECT r.run_id, r.thread_id, r.provider, r.status, r.requested_at, r.completed_at,
                json_extract(r.payload_json, '$.startedAt'),
                json_extract(r.payload_json, '$.modelSelection.model'),
                t.title, json_extract(t.payload_json, '$.worktreePath'),
                {runtime_cols}
         FROM orchestration_v2_projection_runs r
         JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
         {runtime_join}
         WHERE t.deleted_at IS NULL
           AND (r.status IN ({ACTIVE})
                OR (r.completed_at IS NOT NULL AND r.completed_at >= ?1))
         ORDER BY r.requested_at DESC
         LIMIT 32"
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let cutoff = iso(now - DONE_TTL_MS);
    let rows = stmt
        .query_map(params![cutoff], |r| {
            Ok(Row {
                run_id: r.get(0)?,
                thread_id: r.get(1)?,
                provider: r.get(2)?,
                status: r.get(3)?,
                requested_at: r.get(4)?,
                completed_at: r.get(5)?,
                started_at: r.get(6).ok().flatten(),
                model: r.get(7).ok().flatten(),
                title: r.get(8).unwrap_or_default(),
                worktree: r.get(9).ok().flatten(),
                runtime_status: r.get(10).ok().flatten(),
            })
        })
        .map_err(|e| e.to_string())?
        .flatten()
        .collect::<Vec<_>>();

    let mut out = Vec::new();
    for row in rows {
        let mut s = AgentSession::new(AgentKind::T3, &row.thread_id, "sqlite");
        s.title = if row.title.trim().is_empty() { "T3 thread".into() } else { truncate_chars(&row.title, 48) };
        let requested = parse_ts(&row.requested_at).unwrap_or(now);
        s.started_at = row.started_at.as_deref().and_then(parse_ts).unwrap_or(requested);
        s.model = row.model.clone().or_else(|| Some(row.provider.clone()));
        s.cwd = row.worktree.clone();
        let latest = latest_item(conn, &row.run_id).unwrap_or(None);
        s.updated_at = latest.as_ref().and_then(|i| parse_ts(&i.updated_at)).unwrap_or(s.started_at);
        match row.status.as_str() {
            "queued" | "preparing" | "starting" => {
                s.status = AgentStatus::Running;
                s.action = format!("{} · {}", row.status, row.provider);
            }
            "waiting" => {
                s.status = AgentStatus::Waiting;
                s.action = "Waiting for input".into();
            }
            "running" => {
                s.status = if latest.as_ref().is_some_and(|i| i.status == "waiting") {
                    AgentStatus::Waiting
                } else {
                    AgentStatus::Running
                };
                s.action = latest.as_ref().map(describe_item).unwrap_or_else(|| "Running".into());
            }
            other => {
                s.status = if matches!(other, "failed" | "error" | "cancelled" | "interrupted") {
                    AgentStatus::Error
                } else {
                    AgentStatus::Done
                };
                s.finished_at = row.completed_at.as_deref().and_then(parse_ts);
                s.action = match other {
                    "completed" => "Done".to_string(),
                    o => o.to_string(),
                };
            }
        }
        if let Some(rs) = &row.runtime_status {
            if s.status.is_active() && rs == "waiting" {
                s.status = AgentStatus::Waiting;
            }
        }
        // One card per thread: keep the newest run (rows are newest first).
        if !out.iter().any(|o: &AgentSession| o.id == s.id) {
            out.push(s);
        }
    }
    Ok(out)
}

struct Row {
    run_id: String,
    thread_id: String,
    provider: String,
    status: String,
    requested_at: String,
    completed_at: Option<String>,
    started_at: Option<String>,
    model: Option<String>,
    title: String,
    worktree: Option<String>,
    runtime_status: Option<String>,
}

struct Item {
    ty: String,
    status: String,
    updated_at: String,
    title: Option<String>,
    input: Option<String>,
}

fn table_exists(conn: &Connection, name: &str) -> bool {
    conn.query_row("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1", [name], |_| Ok(())).is_ok()
}

fn latest_item(conn: &Connection, run_id: &str) -> rusqlite::Result<Option<Item>> {
    if !table_exists(conn, "orchestration_v2_projection_turn_items") {
        return Ok(None);
    }
    conn.query_row(
        "SELECT type, status, updated_at,
                json_extract(payload_json, '$.title'),
                substr(json_extract(payload_json, '$.input'), 1, 300)
         FROM orchestration_v2_projection_turn_items
         WHERE run_id = ?1
         ORDER BY ordinal DESC LIMIT 1",
        [run_id],
        |r| {
            Ok(Item {
                ty: r.get(0)?,
                status: r.get(1)?,
                updated_at: r.get(2)?,
                title: r.get::<_, Option<String>>(3).ok().flatten(),
                input: r.get::<_, Option<String>>(4).ok().flatten(),
            })
        },
    )
    .optional()
}

fn describe_item(i: &Item) -> String {
    let label = match i.ty.as_str() {
        "command_execution" => "Command",
        "file_change" => "Edit",
        "reasoning" => "Thinking",
        "assistant_message" => "Writing",
        "user_message" => "Thinking",
        "dynamic_tool" => "Tool",
        "subagent" => "Subagent",
        other => other,
    };
    let detail = i
        .title
        .clone()
        .filter(|t| !t.trim().is_empty())
        .or_else(|| i.input.clone())
        .filter(|_| matches!(i.ty.as_str(), "command_execution" | "file_change" | "dynamic_tool" | "subagent"))
        .map(|d| truncate_chars(&d, 60));
    match detail {
        Some(d) if !d.is_empty() => format!("{label} · {d}"),
        _ => label.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents::timeutil::now_ms;

    fn setup() -> (tempfile::TempDir, std::path::PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("statev2.sqlite");
        let c = Connection::open(&p).unwrap();
        c.execute_batch(
            "CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, provider TEXT NOT NULL, provider_thread_id TEXT, status TEXT NOT NULL, requested_at TEXT NOT NULL, completed_at TEXT, payload_json TEXT NOT NULL, provider_instance_id TEXT);
             CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, default_provider TEXT NOT NULL, runtime_mode TEXT NOT NULL, interaction_mode TEXT NOT NULL, active_provider_thread_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL, provider_instance_id TEXT, fork_run_ids_json TEXT);
             CREATE TABLE provider_session_runtime (thread_id TEXT PRIMARY KEY, provider_name TEXT NOT NULL, adapter_key TEXT NOT NULL, runtime_mode TEXT NOT NULL DEFAULT 'full-access', status TEXT NOT NULL, last_seen_at TEXT NOT NULL, resume_cursor_json TEXT, runtime_payload_json TEXT, provider_instance_id TEXT);
             CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT, node_id TEXT, provider_thread_id TEXT, provider_turn_id TEXT, parent_item_id TEXT, ordinal INTEGER NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL, inline_work_output INTEGER NOT NULL DEFAULT 0);",
        )
        .unwrap();
        (dir, p)
    }

    #[test]
    fn running_done_and_old_runs() {
        let (_d, p) = setup();
        let now = now_ms();
        {
            let c = Connection::open(&p).unwrap();
            let thread = |id: &str, title: &str| {
                c.execute(
                    "INSERT INTO orchestration_v2_projection_threads VALUES (?1,'p',?2,'claudeAgent','full-access','default',NULL,'x','x',NULL,NULL,'{\"worktreePath\":\"D:/wt\"}',NULL,NULL)",
                    params![id, title],
                )
                .unwrap();
            };
            thread("t1", "Refactor parser");
            thread("t2", "Write docs");
            thread("t3", "Ancient");
            let run = |id: &str, th: &str, ord: i64, status: &str, req: i64, done: Option<i64>| {
                c.execute(
                    "INSERT INTO orchestration_v2_projection_runs VALUES (?1,?2,?3,'claudeAgent',NULL,?4,?5,?6,?7,NULL)",
                    params![
                        id, th, ord, status, iso(req), done.map(iso),
                        format!("{{\"startedAt\":\"{}\",\"modelSelection\":{{\"model\":\"claude-opus-5-5\"}}}}", iso(req + 500))
                    ],
                )
                .unwrap();
            };
            run("r1a", "t1", 1, "completed", now - 600_000, Some(now - 500_000));
            run("r1b", "t1", 2, "running", now - 20_000, None);
            run("r2", "t2", 1, "completed", now - 60_000, Some(now - 10_000));
            run("r3", "t3", 1, "completed", now - 900_000, Some(now - 800_000));
            c.execute(
                "INSERT INTO orchestration_v2_projection_turn_items VALUES ('i1','t1','r1b',NULL,NULL,NULL,NULL,5,'command_execution','running',?1,'{\"input\":\"cargo test --all\"}',0)",
                params![iso(now - 2_000)],
            )
            .unwrap();
        }
        let conn = open_read_only(&p).unwrap();
        let got = query(&conn, now).unwrap();
        assert_eq!(got.len(), 2, "{got:?}");
        let t1 = got.iter().find(|s| s.id == "t3:t1").unwrap();
        assert_eq!(t1.status, AgentStatus::Running);
        assert_eq!(t1.title, "Refactor parser");
        assert_eq!(t1.action, "Command · cargo test --all");
        assert_eq!(t1.model.as_deref(), Some("claude-opus-5-5"));
        assert_eq!(t1.cwd.as_deref(), Some("D:/wt"));
        assert!((t1.started_at - (now - 19_500)).abs() < 5);
        let t2 = got.iter().find(|s| s.id == "t3:t2").unwrap();
        assert_eq!(t2.status, AgentStatus::Done);
        assert!(t2.finished_at.is_some());
    }
}
