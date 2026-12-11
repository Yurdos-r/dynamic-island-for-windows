//! Shared data model sent to the frontend.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentKind {
    Claude,
    Codex,
    T3,
    Antigravity,
    DeepSeek,
    ZCode,
}

impl AgentKind {
    pub fn as_str(self) -> &'static str {
        match self {
            AgentKind::Claude => "claude",
            AgentKind::Codex => "codex",
            AgentKind::T3 => "t3",
            AgentKind::Antigravity => "antigravity",
            AgentKind::DeepSeek => "deepseek",
            AgentKind::ZCode => "zcode",
        }
    }

    /// Lenient parse used by the webhook (`"claude-code"`, `"Claude"`, `"t3code"`, ...).
    pub fn parse_loose(s: &str) -> Option<Self> {
        let s = s.to_ascii_lowercase();
        if s.contains("claude") {
            Some(AgentKind::Claude)
        } else if s.contains("codex") {
            Some(AgentKind::Codex)
        } else if s.contains("t3") {
            Some(AgentKind::T3)
        } else if s.contains("antigravity") || s.contains("gemini") {
            Some(AgentKind::Antigravity)
        } else if s.contains("deepseek") || s == "dsh" || s.contains("dsh-") {
            Some(AgentKind::DeepSeek)
        } else if s.contains("zcode") || s.contains("zocode") {
            Some(AgentKind::ZCode)
        } else {
            None
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentStatus {
    /// Actively working (thinking, calling tools, streaming).
    Running,
    /// Alive but blocked on the user (permission prompt, question).
    Waiting,
    /// Finished recently; kept on screen for a short grace period.
    Done,
    /// Finished with an error / was aborted.
    Error,
}

impl AgentStatus {
    pub fn is_active(self) -> bool {
        matches!(self, AgentStatus::Running | AgentStatus::Waiting)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSession {
    /// Globally unique id, `"<kind>:<native id>"`.
    pub id: String,
    pub kind: AgentKind,
    /// Task / conversation title.
    pub title: String,
    /// What the agent is doing right now ("Bash: cargo test", "Thinking" ...).
    pub action: String,
    pub status: AgentStatus,
    /// When the current task (turn) started, unix ms.
    pub started_at: i64,
    /// Last observed activity, unix ms.
    pub updated_at: i64,
    /// When the task finished, unix ms (Done / Error only).
    pub finished_at: Option<i64>,
    pub cwd: Option<String>,
    pub model: Option<String>,
    /// Which collector produced this entry ("jsonl", "sqlite", "webhook", "demo").
    pub source: String,
}

impl AgentSession {
    pub fn new(kind: AgentKind, native_id: &str, source: &str) -> Self {
        Self {
            id: format!("{}:{}", kind.as_str(), native_id),
            kind,
            title: String::new(),
            action: String::new(),
            status: AgentStatus::Running,
            started_at: 0,
            updated_at: 0,
            finished_at: None,
            cwd: None,
            model: None,
            source: source.to_string(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceHealth {
    pub kind: AgentKind,
    pub ok: bool,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub agents: Vec<AgentSession>,
    pub demo: bool,
    pub generated_at: i64,
    pub sources: Vec<SourceHealth>,
}

/// One display line from untrusted text: control characters become spaces,
/// whitespace is collapsed, and the result is shortened to at most `max`
/// characters (not bytes), ending in an ellipsis when cut.
pub fn truncate_chars(s: &str, max: usize) -> String {
    let no_ctrl: String = s.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let collapsed: String = no_ctrl.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= max {
        collapsed
    } else if max == 0 {
        String::new()
    } else {
        let mut out: String = collapsed.chars().take(max.saturating_sub(1)).collect();
        out.push('…');
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncate_handles_cjk_and_whitespace() {
        assert_eq!(truncate_chars("  a \n b  ", 10), "a b");
        assert_eq!(truncate_chars("你好世界你好世界", 5), "你好世界…");
    }

    #[test]
    fn kind_parse_loose() {
        assert_eq!(AgentKind::parse_loose("Claude-Code"), Some(AgentKind::Claude));
        assert_eq!(AgentKind::parse_loose("t3code"), Some(AgentKind::T3));
        assert_eq!(AgentKind::parse_loose("gemini"), Some(AgentKind::Antigravity));
        assert_eq!(AgentKind::parse_loose("deepseek-harness"), Some(AgentKind::DeepSeek));
        assert_eq!(AgentKind::parse_loose("dsh"), Some(AgentKind::DeepSeek));
        assert_eq!(AgentKind::parse_loose("zocode"), Some(AgentKind::ZCode));
        assert_eq!(AgentKind::parse_loose("ZCode"), Some(AgentKind::ZCode));
        assert_eq!(AgentKind::parse_loose("cursor"), None);
    }
}
