//! `agents` topic: what the AI coding agents on this machine are doing
//! (Claude Code, Codex, T3 Code, Antigravity, DeepSeek Harness, ZCode).
//!
//! The collectors, the merge step and the webhook come from agent-island
//! v0.2.0 (<https://github.com/Catabaka/agent-island>, MIT, see LICENSE-agent-island
//! in this folder). They are strictly read-only: JSONL logs are tailed, SQLite
//! databases are opened read-only without creating `-wal`/`-shm` files.
//!
//! Threading: one `agents` thread, started on the first subscribe or
//! configure. While the topic is subscribed it polls every
//! `poll_interval_ms` (results are cached by file stamp, so an unchanged
//! source costs one `stat`); while it is not, the thread blocks on its channel
//! and holds no collector state or webhook listener.

pub mod aggregator;
pub mod model;
pub mod sources;
pub mod timeutil;
pub mod webhook;

#[cfg(test)]
mod prop;
#[cfg(test)]
mod properties;

use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::sync::OnceLock;
use std::time::Duration;

use serde_json::{json, Value};

use crate::hub::{hub, Topic};
use crate::protocol::result_line;
use aggregator::Aggregator;
use sources::files::home_dir;
use sources::Source;
use webhook::{WebhookServer, WebhookStore};

pub const DEFAULT_POLL_MS: u64 = 1500;
const MIN_POLL_MS: u64 = 500;
const MAX_POLL_MS: u64 = 10_000;

/// Settings sent by the app with `agents.configure`.
#[derive(Debug, Clone, PartialEq)]
pub struct AgentsConfig {
    /// Hide Claude Code sessions that T3 Code started (T3 already reports them).
    pub dedupe_t3_claude: bool,
    pub poll_interval_ms: u64,
    /// Loopback port of the optional webhook; 0 keeps it off.
    pub webhook_port: u16,
}

impl Default for AgentsConfig {
    fn default() -> Self {
        Self { dedupe_t3_claude: true, poll_interval_ms: DEFAULT_POLL_MS, webhook_port: 0 }
    }
}

impl AgentsConfig {
    /// Lenient parse of the command's fields; missing or invalid fields keep
    /// their defaults.
    pub fn from_command(obj: &serde_json::Map<String, Value>) -> Self {
        let defaults = Self::default();
        Self {
            dedupe_t3_claude: obj.get("dedupeT3Claude").and_then(Value::as_bool).unwrap_or(defaults.dedupe_t3_claude),
            poll_interval_ms: obj
                .get("pollIntervalMs")
                .and_then(Value::as_u64)
                .unwrap_or(defaults.poll_interval_ms)
                .clamp(MIN_POLL_MS, MAX_POLL_MS),
            webhook_port: obj
                .get("webhookPort")
                .and_then(Value::as_u64)
                .and_then(|p| u16::try_from(p).ok())
                .unwrap_or(defaults.webhook_port),
        }
    }
}

enum Msg {
    Subscription,
    Configure {
        id: Value,
        config: AgentsConfig,
    },
    /// The webhook accepted an event: publish now.
    Pushed,
}

static TX: OnceLock<Sender<Msg>> = OnceLock::new();

fn sender() -> &'static Sender<Msg> {
    TX.get_or_init(|| {
        let (tx, rx) = channel::<Msg>();
        std::thread::Builder::new().name("agents".into()).spawn(move || run(rx)).expect("spawn agents thread");
        tx
    })
}

pub fn notify_subscription_changed() {
    let _ = sender().send(Msg::Subscription);
}

pub fn configure(id: Value, config: AgentsConfig) {
    let _ = sender().send(Msg::Configure { id, config });
}

/// The six read-only collectors, rooted at the user's home directory.
pub fn default_sources() -> Vec<Box<dyn Source>> {
    let home = home_dir();
    vec![
        Box::new(sources::claude::ClaudeSource::new(home.join(".claude").join("projects"))),
        Box::new(sources::codex::CodexSource::new(home.join(".codex"))),
        Box::new(sources::t3::T3Source::new(home.join(".t3"))),
        Box::new(sources::antigravity::AntigravitySource::new(&home.join(".gemini"))),
        Box::new(sources::deepseek::DeepSeekSource::new(&home.join(".dsh"))),
        Box::new(sources::zcode::ZCodeSource::new(&home.join(".zcode"))),
    ]
}

/// The topic value. `updatedAt` is ignored by the hub's change detection, so
/// a tick that changes nothing visible emits nothing.
pub fn topic_value(snapshot: &model::Snapshot) -> Value {
    json!({
        "agents": snapshot.agents,
        "sources": snapshot.sources,
        "updatedAt": snapshot.generated_at,
    })
}

struct Running {
    aggregator: Aggregator,
    webhook: Option<WebhookServer>,
    webhook_port: u16,
}

fn run(rx: std::sync::mpsc::Receiver<Msg>) {
    let mut config = AgentsConfig::default();
    let mut running: Option<Running> = None;
    let mut inbox: Vec<Msg> = Vec::new();

    loop {
        // Take everything already queued, so a configure sent just before the
        // subscribe is applied before the first (possibly slow, cold-cache)
        // collection pass rather than after it.
        while let Ok(m) = rx.try_recv() {
            inbox.push(m);
        }
        let mut replies = Vec::new();
        for m in inbox.drain(..) {
            if let Msg::Configure { id, config: next } = m {
                config = next;
                replies.push(id);
            }
        }

        // Start or stop the collectors to match the subscription.
        let subscribed = hub().is_subscribed(Topic::Agents);
        if subscribed && running.is_none() {
            let aggregator = Aggregator::new(default_sources(), WebhookStore::default());
            running = Some(Running { aggregator, webhook: None, webhook_port: 0 });
        } else if !subscribed {
            // Dropping the webhook server frees its port.
            running = None;
        }

        if let Some(r) = running.as_mut() {
            sync_webhook(r, &config);
        }
        for id in replies {
            let extra = [
                ("pollIntervalMs", json!(config.poll_interval_ms)),
                ("webhook", webhook_status(running.as_ref(), &config)),
            ];
            hub().send_line(result_line(&id, true, &extra));
        }
        if let Some(r) = running.as_mut() {
            tick(r, &config);
        }

        let next = if running.is_some() {
            match rx.recv_timeout(Duration::from_millis(config.poll_interval_ms)) {
                Ok(m) => Some(m),
                Err(RecvTimeoutError::Timeout) => None,
                Err(RecvTimeoutError::Disconnected) => return,
            }
        } else {
            match rx.recv() {
                Ok(m) => Some(m),
                Err(_) => return,
            }
        };
        inbox.extend(next);
    }
}

fn webhook_status(r: Option<&Running>, config: &AgentsConfig) -> Value {
    match r {
        _ if config.webhook_port == 0 => json!("off"),
        None => json!("idle"),
        Some(Running { webhook: Some(w), .. }) => {
            json!(format!("listening on 127.0.0.1:{}", w.port().unwrap_or(config.webhook_port)))
        }
        Some(_) => json!(format!("port {} unavailable", config.webhook_port)),
    }
}

/// Listens on the configured port. A port that failed is retried only when
/// the setting changes or the topic is re-subscribed.
fn sync_webhook(r: &mut Running, config: &AgentsConfig) {
    let wanted = config.webhook_port;
    if wanted == r.webhook_port {
        return;
    }
    r.webhook = None;
    r.webhook_port = wanted;
    if wanted == 0 {
        return;
    }
    let store = r.aggregator.webhook.clone();
    match webhook::spawn_server(wanted, store, || {
        if let Some(tx) = TX.get() {
            let _ = tx.send(Msg::Pushed);
        }
    }) {
        Ok(server) => r.webhook = Some(server),
        Err(e) => hub().warn("agents", format!("webhook port {wanted} unavailable: {e}")),
    }
}

fn tick(r: &mut Running, config: &AgentsConfig) {
    for src in r.aggregator.sources.iter_mut() {
        src.configure(config);
    }
    let snapshot = r.aggregator.tick(false);
    let force = hub().take_initial(Topic::Agents);
    hub().publish(Topic::Agents, topic_value(&snapshot), force);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_parse_is_lenient_and_clamped() {
        let parse = |v: Value| AgentsConfig::from_command(v.as_object().unwrap());
        assert_eq!(parse(json!({})), AgentsConfig::default());
        let c = parse(json!({"dedupeT3Claude": false, "pollIntervalMs": 50, "webhookPort": 47890}));
        assert_eq!(c, AgentsConfig { dedupe_t3_claude: false, poll_interval_ms: MIN_POLL_MS, webhook_port: 47890 });
        let c = parse(json!({"pollIntervalMs": 999_999, "webhookPort": 70000, "dedupeT3Claude": "yes"}));
        assert_eq!(c, AgentsConfig { dedupe_t3_claude: true, poll_interval_ms: MAX_POLL_MS, webhook_port: 0 });
    }

    #[test]
    fn topic_value_hides_generation_time_from_dedupe() {
        let snap = |at| model::Snapshot { agents: vec![], demo: false, generated_at: at, sources: vec![] };
        let a = crate::protocol::dedupe_key(&topic_value(&snap(1)));
        let b = crate::protocol::dedupe_key(&topic_value(&snap(2)));
        assert_eq!(a, b);
    }
}
