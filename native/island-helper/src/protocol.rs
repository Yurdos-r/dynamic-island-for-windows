//! Wire protocol (JSON Lines over stdio). Pure code: no Win32 here, so it is
//! fully covered by `cargo test`.

use serde_json::{json, Value};

pub const PROTOCOL_VERSION: u32 = 1;
pub const HELPER_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Every topic the helper can publish, in a fixed order (also the index order
/// used by `hub::Topic`).
pub const TOPICS: [&str; 9] =
    ["media", "clipboard", "privacy", "taskbar", "gpu", "disk", "keyboard", "process", "agents"];

#[derive(Debug, Clone, PartialEq)]
pub enum Command {
    Subscribe {
        id: Value,
        topics: Vec<String>,
    },
    Unsubscribe {
        id: Value,
        topics: Vec<String>,
    },
    MediaControl {
        id: Value,
        action: String,
        /// Raw `positionSeconds` field (parsed lazily, only `seek` needs it).
        position: Option<Value>,
    },
    /// Sends a media key (toggle-play / previous-track / next-track) without
    /// looking at the SMTC session first.
    MediaKey {
        id: Value,
        action: String,
    },
    /// Settings for the `agents` topic (the raw command object; parsed by
    /// `agents::AgentsConfig::from_command`).
    AgentsConfigure {
        id: Value,
        fields: serde_json::Map<String, Value>,
    },
    Ping {
        id: Value,
    },
    Unknown {
        id: Value,
        cmd: String,
    },
}

/// Parses one stdin line. `Err` means the line is not a JSON object at all, so
/// there is no `id` to answer to (the caller logs it instead).
pub fn parse_command(line: &str) -> Result<Command, String> {
    let value: Value = serde_json::from_str(line).map_err(|e| format!("invalid JSON: {e}"))?;
    let obj = value.as_object().ok_or_else(|| "command must be a JSON object".to_string())?;
    let id = obj.get("id").cloned().unwrap_or(Value::Null);
    let cmd = obj.get("cmd").and_then(Value::as_str).unwrap_or("").to_string();

    Ok(match cmd.as_str() {
        "subscribe" => Command::Subscribe { id, topics: topic_list(obj.get("topics")) },
        "unsubscribe" => Command::Unsubscribe { id, topics: topic_list(obj.get("topics")) },
        "media.control" => Command::MediaControl {
            id,
            action: obj.get("action").and_then(Value::as_str).unwrap_or("").to_string(),
            position: obj.get("positionSeconds").cloned(),
        },
        "media.key" => {
            Command::MediaKey { id, action: obj.get("action").and_then(Value::as_str).unwrap_or("").to_string() }
        }
        "agents.configure" => Command::AgentsConfigure { id, fields: obj.clone() },
        "ping" => Command::Ping { id },
        _ => Command::Unknown { id, cmd },
    })
}

/// Accepts `["a","b"]` or a bare `"a"`; anything else is an empty list.
fn topic_list(value: Option<&Value>) -> Vec<String> {
    match value {
        Some(Value::Array(items)) => {
            items.iter().filter_map(Value::as_str).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect()
        }
        Some(Value::String(s)) if !s.trim().is_empty() => vec![s.trim().to_string()],
        _ => Vec::new(),
    }
}

/// Mirrors PowerShell's `[double]$Command.positionSeconds` coercion: missing,
/// null or blank means 0; numbers and numeric strings are accepted.
pub fn parse_position_seconds(value: Option<&Value>) -> Result<f64, String> {
    match value {
        None | Some(Value::Null) => Ok(0.0),
        Some(Value::Bool(b)) => Ok(if *b { 1.0 } else { 0.0 }),
        Some(Value::Number(n)) => {
            n.as_f64().filter(|v| v.is_finite()).ok_or_else(|| "positionSeconds is not a finite number".to_string())
        }
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return Ok(0.0);
            }
            trimmed
                .parse::<f64>()
                .ok()
                .filter(|v| v.is_finite())
                .ok_or_else(|| format!("positionSeconds is not a number: {trimmed}"))
        }
        Some(_) => Err("positionSeconds is not a number".to_string()),
    }
}

pub fn hello_line() -> String {
    topic_line(
        "hello",
        &json!({
            "protocol": PROTOCOL_VERSION,
            "version": HELPER_VERSION,
            "topics": TOPICS,
            "pid": std::process::id(),
        }),
    )
}

/// `{"t":"<topic>","v":<value>}` with `t` first for readability.
pub fn topic_line(topic: &str, value: &Value) -> String {
    format!("{{\"t\":{},\"v\":{}}}", Value::String(topic.to_string()), value)
}

/// `{"t":"result","id":..,"ok":..,<extra fields>}`.
pub fn result_line(id: &Value, ok: bool, extra: &[(&str, Value)]) -> String {
    let mut line = String::with_capacity(64);
    line.push_str("{\"t\":\"result\",\"id\":");
    line.push_str(&id.to_string());
    line.push_str(",\"ok\":");
    line.push_str(if ok { "true" } else { "false" });
    for (key, value) in extra {
        line.push(',');
        line.push_str(&Value::String((*key).to_string()).to_string());
        line.push(':');
        line.push_str(&value.to_string());
    }
    line.push('}');
    line
}

pub fn log_line(level: &str, topic: &str, error: &str) -> String {
    topic_line("log", &json!({ "level": level, "topic": topic, "error": error }))
}

/// Change-detection key for a topic value: the serialized value without its
/// `updatedAt` timestamp (which changes on every read).
pub fn dedupe_key(value: &Value) -> String {
    match value {
        Value::Object(map) if map.contains_key("updatedAt") => {
            let mut copy = map.clone();
            copy.remove("updatedAt");
            Value::Object(copy).to_string()
        }
        other => other.to_string(),
    }
}

/// .NET `[Math]::Round(double)` (banker's rounding), which every PowerShell
/// helper used. Kept identical so the numbers match the old helpers exactly.
pub fn dotnet_round(value: f64) -> f64 {
    value.round_ties_even()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_subscribe_and_unsubscribe() {
        let cmd = parse_command(r#"{"id":1,"cmd":"subscribe","topics":["media","clipboard"]}"#).unwrap();
        assert_eq!(cmd, Command::Subscribe { id: json!(1), topics: vec!["media".into(), "clipboard".into()] });
        let cmd = parse_command(r#"{"id":"x","cmd":"unsubscribe","topics":"gpu"}"#).unwrap();
        assert_eq!(cmd, Command::Unsubscribe { id: json!("x"), topics: vec!["gpu".into()] });
        let cmd = parse_command(r#"{"id":2,"cmd":"subscribe"}"#).unwrap();
        assert_eq!(cmd, Command::Subscribe { id: json!(2), topics: vec![] });
    }

    #[test]
    fn parses_media_control() {
        let cmd = parse_command(r#"{"id":7,"cmd":"media.control","action":"seek","positionSeconds":12.5}"#).unwrap();
        assert_eq!(cmd, Command::MediaControl { id: json!(7), action: "seek".into(), position: Some(json!(12.5)) });
        let cmd = parse_command(r#"{"id":8,"cmd":"media.control","action":"toggle-play"}"#).unwrap();
        assert_eq!(cmd, Command::MediaControl { id: json!(8), action: "toggle-play".into(), position: None });
    }

    #[test]
    fn parses_media_key() {
        let cmd = parse_command(r#"{"id":9,"cmd":"media.key","action":"next-track"}"#).unwrap();
        assert_eq!(cmd, Command::MediaKey { id: json!(9), action: "next-track".into() });
        let cmd = parse_command(r#"{"id":10,"cmd":"media.key"}"#).unwrap();
        assert_eq!(cmd, Command::MediaKey { id: json!(10), action: String::new() });
    }

    #[test]
    fn parses_ping_unknown_and_errors() {
        assert_eq!(parse_command(r#"{"id":3,"cmd":"ping"}"#).unwrap(), Command::Ping { id: json!(3) });
        assert_eq!(
            parse_command(r#"{"cmd":"nope"}"#).unwrap(),
            Command::Unknown { id: Value::Null, cmd: "nope".into() }
        );
        assert!(parse_command("not json").is_err());
        assert!(parse_command("[1,2]").is_err());
        assert!(parse_command("").is_err());
    }

    #[test]
    fn position_coercion_matches_powershell() {
        assert_eq!(parse_position_seconds(None), Ok(0.0));
        assert_eq!(parse_position_seconds(Some(&Value::Null)), Ok(0.0));
        assert_eq!(parse_position_seconds(Some(&json!(42))), Ok(42.0));
        assert_eq!(parse_position_seconds(Some(&json!(" 12.5 "))), Ok(12.5));
        assert_eq!(parse_position_seconds(Some(&json!(""))), Ok(0.0));
        assert!(parse_position_seconds(Some(&json!("abc"))).is_err());
        assert!(parse_position_seconds(Some(&json!([1]))).is_err());
    }

    #[test]
    fn result_and_topic_lines_are_valid_json() {
        let line = result_line(&json!(5), true, &[("action", json!("seek")), ("requestedPositionTicks", json!(10))]);
        assert!(line.starts_with("{\"t\":\"result\",\"id\":5,\"ok\":true"));
        let parsed: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(parsed["action"], "seek");
        assert_eq!(parsed["requestedPositionTicks"], 10);

        let line = topic_line("keyboard", &json!({"capsLock": true}));
        assert_eq!(line, r#"{"t":"keyboard","v":{"capsLock":true}}"#);

        let hello: Value = serde_json::from_str(&hello_line()).unwrap();
        assert_eq!(hello["t"], "hello");
        assert_eq!(hello["v"]["protocol"], 1);
        assert_eq!(hello["v"]["topics"].as_array().unwrap().len(), TOPICS.len());

        let log: Value = serde_json::from_str(&log_line("warn", "gpu", "boom \"quoted\"")).unwrap();
        assert_eq!(log["v"]["error"], "boom \"quoted\"");
    }

    #[test]
    fn dedupe_key_ignores_updated_at() {
        let a = json!({"playing": true, "updatedAt": 1});
        let b = json!({"playing": true, "updatedAt": 2});
        let c = json!({"playing": false, "updatedAt": 2});
        assert_eq!(dedupe_key(&a), dedupe_key(&b));
        assert_ne!(dedupe_key(&a), dedupe_key(&c));
    }

    #[test]
    fn dotnet_round_is_bankers() {
        assert_eq!(dotnet_round(2.5), 2.0);
        assert_eq!(dotnet_round(3.5), 4.0);
        assert_eq!(dotnet_round(2.4), 2.0);
        assert_eq!(dotnet_round(-0.5), -0.0);
    }
}
