//! Antigravity (desktop + CLI): read-only queries against
//! `~/.gemini/antigravity{,-cli}/conversation_summaries.db`.

use std::path::{Path, PathBuf};

use rusqlite::Connection;

use super::sqlite::open_read_only;
use super::Source;
use crate::agents::model::{truncate_chars, AgentKind, AgentSession, AgentStatus};
use crate::agents::timeutil::parse_ts;

/// A non-idle row that has not been touched for this long is a leftover from
/// a crash, not a live run.
pub const ANTIGRAVITY_STALE_MS: i64 = 6 * 60 * 60_000;

const QUERY: &str = "
SELECT conversation_id, title, preview, step_count, last_modified_time,
       status, CAST(not_fully_idle AS INTEGER), last_user_input_time,
       workspace_uris, agent_name
FROM conversation_summaries
WHERE (status != 'CASCADE_RUN_STATUS_IDLE' OR not_fully_idle != 0)
  AND killed = 0
ORDER BY last_modified_time DESC
LIMIT 32";

pub struct AntigravitySource {
    /// (label, db path), e.g. ("desktop", ~/.gemini/antigravity/conversation_summaries.db)
    dbs: Vec<(String, PathBuf)>,
}

impl AntigravitySource {
    pub fn new(gemini_home: &Path) -> Self {
        Self {
            dbs: vec![
                ("desktop".into(), gemini_home.join("antigravity").join("conversation_summaries.db")),
                ("cli".into(), gemini_home.join("antigravity-cli").join("conversation_summaries.db")),
            ],
        }
    }
}

impl Source for AntigravitySource {
    fn kind(&self) -> AgentKind {
        AgentKind::Antigravity
    }

    fn collect(&mut self, now: i64) -> Result<Vec<AgentSession>, String> {
        let mut out = Vec::new();
        let mut errors = Vec::new();
        let mut any_ok = false;
        for (label, path) in &self.dbs {
            match open_read_only(path).and_then(|c| query(&c, label, now)) {
                Ok(mut v) => {
                    any_ok = true;
                    out.append(&mut v);
                }
                Err(e) => errors.push(e),
            }
        }
        if any_ok {
            Ok(out)
        } else {
            Err(errors.join("; "))
        }
    }
}

pub fn query(conn: &Connection, label: &str, now: i64) -> Result<Vec<AgentSession>, String> {
    let mut stmt = conn.prepare(QUERY).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1).unwrap_or_default(),
                r.get::<_, String>(2).unwrap_or_default(),
                r.get::<_, i64>(3).unwrap_or(0),
                r.get::<_, String>(4).unwrap_or_default(),
                r.get::<_, String>(5).unwrap_or_default(),
                r.get::<_, i64>(6).unwrap_or(0),
                r.get::<_, String>(7).unwrap_or_default(),
                r.get::<_, String>(8).unwrap_or_default(),
                r.get::<_, String>(9).unwrap_or_default(),
            ))
        })
        .map_err(|e| e.to_string())?;

    let mut out = Vec::new();
    for row in rows.flatten() {
        let (id, title, preview, steps, modified, status, not_idle, last_input, uris, agent) = row;
        // Legacy rows have an empty status and are not live runs.
        if status.is_empty() && not_idle == 0 {
            continue;
        }
        let updated = parse_ts(&modified).unwrap_or(0);
        if updated > 0 && now - updated > ANTIGRAVITY_STALE_MS {
            continue;
        }
        let mut s = AgentSession::new(AgentKind::Antigravity, &format!("{label}/{id}"), "sqlite");
        let raw_title = if !title.trim().is_empty() { title } else { preview };
        s.title = truncate_chars(&raw_title, 48);
        if s.title.is_empty() {
            s.title = "Antigravity".into();
        }
        let short = status.trim_start_matches("CASCADE_RUN_STATUS_").to_ascii_lowercase();
        s.status =
            if short.contains("wait") || short.contains("user") { AgentStatus::Waiting } else { AgentStatus::Running };
        let phase = if status == "CASCADE_RUN_STATUS_IDLE" { "finishing".to_string() } else { short.replace('_', " ") };
        s.action = format!("{phase} · step {steps}");
        s.started_at = parse_ts(&last_input).filter(|t| *t > 0).unwrap_or(updated);
        s.updated_at = updated;
        s.cwd = first_workspace(&uris);
        if !agent.is_empty() {
            s.model = Some(agent);
        }
        out.push(s);
    }
    Ok(out)
}

/// `["file:///D:/cc%20work"]` -> `D:/cc work`
pub fn first_workspace(uris_json: &str) -> Option<String> {
    let v: Vec<String> = serde_json::from_str(uris_json).ok()?;
    let first = v.into_iter().next()?;
    let path = first.strip_prefix("file:///").unwrap_or(&first);
    Some(percent_decode(path))
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Some(b) = std::str::from_utf8(&bytes[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok())
            {
                out.push(b);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents::timeutil::now_ms;

    const SCHEMA: &str = "CREATE TABLE `conversation_summaries` (`conversation_id` text,`title` text NOT NULL DEFAULT \"\",`preview` text NOT NULL DEFAULT \"\",`step_count` integer NOT NULL DEFAULT 0,`last_modified_time` datetime NOT NULL,`workspace_uris` text NOT NULL,`status` text NOT NULL DEFAULT \"\",`source` text NOT NULL DEFAULT \"\",`project_id` text NOT NULL DEFAULT \"\",`agent_name` text NOT NULL DEFAULT \"\",`parent_conversation_id` text NOT NULL DEFAULT \"\",`nesting_depth` integer NOT NULL DEFAULT 0,`battle_id` text NOT NULL DEFAULT \"\",`winning_conversation_id` text NOT NULL DEFAULT \"\",`not_fully_idle` numeric NOT NULL DEFAULT false,`killed` numeric NOT NULL DEFAULT false,`last_user_input_time` datetime NOT NULL,`last_user_input_step_index` integer NOT NULL DEFAULT -1,`app_data_dir` text NOT NULL DEFAULT \"\",`raw_summary` blob,`group_id` text NOT NULL DEFAULT \"\",PRIMARY KEY (`conversation_id`));";

    fn fmt(ms: i64) -> String {
        chrono::DateTime::from_timestamp_millis(ms).unwrap().format("%Y-%m-%d %H:%M:%S%.6f").to_string() + "1+00:00"
        // 7-digit fraction like real Antigravity rows
    }

    #[test]
    fn query_filters_idle_legacy_stale_and_killed() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("conversation_summaries.db");
        let now = now_ms();
        {
            let c = Connection::open(&p).unwrap();
            c.execute_batch(SCHEMA).unwrap();
            let ins = "INSERT INTO conversation_summaries (conversation_id,title,preview,step_count,last_modified_time,workspace_uris,status,not_fully_idle,killed,last_user_input_time) VALUES (?1,?2,'prev',?3,?4,'[\"file:///D:/cc%20work\"]',?5,?6,?7,?8)";
            let rows: &[(&str, &str, i64, i64, &str, i64, i64)] = &[
                ("run", "Build feature", 12, now - 1000, "CASCADE_RUN_STATUS_RUNNING", 1, 0),
                ("idle", "Old", 3, now - 1000, "CASCADE_RUN_STATUS_IDLE", 0, 0),
                ("tail", "", 4, now - 1000, "CASCADE_RUN_STATUS_IDLE", 1, 0),
                ("legacy", "Legacy", 1, now - 1000, "", 0, 0),
                ("stale", "Stale", 1, now - ANTIGRAVITY_STALE_MS - 1000, "CASCADE_RUN_STATUS_RUNNING", 1, 0),
                ("killed", "Killed", 1, now - 1000, "CASCADE_RUN_STATUS_RUNNING", 1, 1),
                ("wait", "Ask", 2, now - 1000, "CASCADE_RUN_STATUS_WAITING_FOR_USER", 1, 0),
            ];
            for (id, title, steps, t, status, nfi, killed) in rows {
                c.execute(ins, rusqlite::params![id, title, steps, fmt(*t), status, nfi, killed, fmt(now - 60_000)])
                    .unwrap();
            }
        }
        let conn = open_read_only(&p).unwrap();
        let mut got = query(&conn, "cli", now).unwrap();
        got.sort_by(|a, b| a.id.cmp(&b.id));
        let ids: Vec<_> = got.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, vec!["antigravity:cli/run", "antigravity:cli/tail", "antigravity:cli/wait"]);
        let run = &got[0];
        assert_eq!(run.title, "Build feature");
        assert_eq!(run.action, "running · step 12");
        assert_eq!(run.status, AgentStatus::Running);
        assert_eq!(run.cwd.as_deref(), Some("D:/cc work"));
        assert!((run.started_at - (now - 60_000)).abs() < 5);
        assert_eq!(got[1].title, "prev");
        assert_eq!(got[2].status, AgentStatus::Waiting);
    }

    #[test]
    fn decode_uri() {
        assert_eq!(first_workspace("[\"file:///D:/a%20b/%E4%BD%A0\"]").as_deref(), Some("D:/a b/你"));
        assert_eq!(first_workspace("[]"), None);
        assert_eq!(first_workspace("bad"), None);
    }
}
