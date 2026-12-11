//! Data sources. Every collector is strictly read-only: SQLite databases are
//! opened with `SQLITE_OPEN_READ_ONLY` + `PRAGMA query_only`, and JSONL logs
//! are only opened for reading.

pub mod antigravity;
pub mod claude;
pub mod codex;
pub mod deepseek;
pub mod files;
pub mod sqlite;
pub mod t3;
pub mod zcode;

use crate::agents::model::{AgentKind, AgentSession};

/// How long a finished task stays visible (ms).
pub const DONE_TTL_MS: i64 = 90_000;
/// A "running" JSONL session with no writes for this long is considered dead.
pub const STALE_MS: i64 = 10 * 60_000;
/// Same, but while a tool call is pending (long builds/tests are common).
pub const STALE_TOOL_MS: i64 = 30 * 60_000;

pub trait Source: Send {
    fn kind(&self) -> AgentKind;
    /// Returns active sessions plus sessions that finished within [`DONE_TTL_MS`].
    fn collect(&mut self, now_ms: i64) -> Result<Vec<AgentSession>, String>;
    /// Applies user settings that affect collection (default: nothing).
    fn configure(&mut self, _settings: &crate::agents::AgentsConfig) {}
}

/// Short human-readable description of a tool call.
pub fn describe_tool(name: &str, input: &serde_json::Value) -> String {
    use crate::agents::model::truncate_chars;
    let s = |k: &str| input.get(k).and_then(|v| v.as_str()).unwrap_or("");
    let file = |k: &str| {
        let p = s(k);
        p.rsplit(['/', '\\']).next().unwrap_or(p).to_string()
    };
    let detail = match name {
        "Bash" | "PowerShell" | "shell" | "exec_command" | "local_shell" | "pwsh" | "bash" => {
            let d = s("description");
            if !d.is_empty() {
                d.to_string()
            } else if !s("command").is_empty() {
                s("command").to_string()
            } else {
                s("cmd").to_string()
            }
        }
        "Read" | "Edit" | "Write" | "MultiEdit" | "NotebookEdit" | "read" | "edit" | "write" | "read_image" => {
            file("file_path")
        }
        "Grep" | "Glob" | "grep" | "glob" => s("pattern").to_string(),
        "WebFetch" | "web_fetch" => s("url").to_string(),
        "WebSearch" | "web_search" => {
            let q = s("query");
            if !q.is_empty() {
                q.to_string()
            } else {
                input
                    .get("queries")
                    .and_then(|v| v.as_array())
                    .and_then(|a| a.first())
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string()
            }
        }
        "Task" | "Agent" | "subagent" => s("description").to_string(),
        "apply_patch" => "patch".to_string(),
        _ => String::new(),
    };
    if detail.is_empty() {
        name.to_string()
    } else {
        format!("{name} · {}", truncate_chars(&detail, 60))
    }
}
