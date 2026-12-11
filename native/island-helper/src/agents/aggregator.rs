//! Merges all sources + webhook pushes into one ordered list, and keeps
//! recently finished agents on screen for a short grace period.

use std::collections::HashMap;

use crate::agents::model::{AgentSession, AgentStatus, Snapshot, SourceHealth};
use crate::agents::sources::{Source, DONE_TTL_MS};
use crate::agents::timeutil::now_ms;
use crate::agents::webhook::WebhookStore;

pub struct Aggregator {
    pub sources: Vec<Box<dyn Source>>,
    pub webhook: WebhookStore,
    prev: HashMap<String, AgentSession>,
}

impl Aggregator {
    pub fn new(sources: Vec<Box<dyn Source>>, webhook: WebhookStore) -> Self {
        Self { sources, webhook, prev: HashMap::new() }
    }

    pub fn tick(&mut self, demo: bool) -> Snapshot {
        let now = now_ms();
        let mut collected = Vec::new();
        let mut health = Vec::new();
        for src in self.sources.iter_mut() {
            match src.collect(now) {
                Ok(v) => {
                    let active = v.iter().filter(|s| s.status.is_active()).count();
                    health.push(SourceHealth { kind: src.kind(), ok: true, detail: format!("{active} active") });
                    collected.extend(v);
                }
                Err(e) => health.push(SourceHealth { kind: src.kind(), ok: false, detail: e }),
            }
        }
        let pushed = self.webhook.snapshot(now);
        let agents = merge(&self.prev, collected, pushed, now);
        self.prev = agents.iter().map(|a| (a.id.clone(), a.clone())).collect();
        Snapshot { agents, demo, generated_at: now, sources: health }
    }
}

/// Pure merge step (unit-tested):
/// 1. de-duplicate polled sessions by id (keep the most recently updated);
/// 2. overlay webhook pushes, which are fresher than polling;
/// 3. sessions that were active last tick but vanished become `Done`;
/// 4. drop finished sessions older than [`DONE_TTL_MS`];
/// 5. order: active (oldest start first), then finished (newest first).
pub fn merge(
    prev: &HashMap<String, AgentSession>,
    polled: Vec<AgentSession>,
    pushed: Vec<AgentSession>,
    now: i64,
) -> Vec<AgentSession> {
    let mut map: HashMap<String, AgentSession> = HashMap::new();
    for s in polled {
        match map.get(&s.id) {
            Some(existing) if existing.updated_at >= s.updated_at => {}
            _ => {
                map.insert(s.id.clone(), s);
            }
        }
    }
    for w in pushed {
        match map.get_mut(&w.id) {
            Some(base) => {
                if w.updated_at >= base.updated_at {
                    base.status = w.status;
                    base.updated_at = w.updated_at;
                    base.finished_at = w.finished_at;
                    if !w.action.is_empty() {
                        base.action = w.action.clone();
                    }
                    if w.status == AgentStatus::Running && w.started_at > base.started_at {
                        base.started_at = w.started_at;
                    }
                    if base.title.is_empty() {
                        base.title = w.title.clone();
                    }
                    base.source = "jsonl+webhook".into();
                }
            }
            None => {
                let mut w = w;
                if w.title.is_empty() {
                    w.title =
                        w.cwd.as_deref().and_then(|c| c.rsplit(['/', '\\']).next()).unwrap_or("Agent").to_string();
                }
                map.insert(w.id.clone(), w);
            }
        }
    }
    for (id, old) in prev {
        if map.contains_key(id) {
            continue;
        }
        if old.status.is_active() {
            let mut done = old.clone();
            done.status = AgentStatus::Done;
            done.finished_at = Some(now);
            done.action = "Finished".into();
            map.insert(id.clone(), done);
        } else if old.finished_at.is_some_and(|f| now - f <= DONE_TTL_MS) {
            map.insert(id.clone(), old.clone());
        }
    }
    let mut out: Vec<AgentSession> = map
        .into_values()
        .filter(|s| s.status.is_active() || s.finished_at.is_some_and(|f| now - f <= DONE_TTL_MS))
        .collect();
    out.sort_by(|a, b| {
        b.status
            .is_active()
            .cmp(&a.status.is_active())
            .then_with(|| {
                if a.status.is_active() {
                    a.started_at.cmp(&b.started_at)
                } else {
                    b.finished_at.cmp(&a.finished_at)
                }
            })
            .then_with(|| a.id.cmp(&b.id))
    });
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents::model::AgentKind;

    fn sess(kind: AgentKind, id: &str, status: AgentStatus, started: i64, updated: i64) -> AgentSession {
        let mut s = AgentSession::new(kind, id, "test");
        s.status = status;
        s.started_at = started;
        s.updated_at = updated;
        s.title = id.to_string();
        if !status.is_active() {
            s.finished_at = Some(updated);
        }
        s
    }

    #[test]
    fn vanished_active_becomes_done_then_expires() {
        let now = 1_000_000;
        let a = sess(AgentKind::Antigravity, "a", AgentStatus::Running, now - 5000, now - 100);
        let out = merge(&HashMap::new(), vec![a.clone()], vec![], now);
        assert_eq!(out.len(), 1);
        let prev: HashMap<_, _> = out.iter().map(|s| (s.id.clone(), s.clone())).collect();

        let out = merge(&prev, vec![], vec![], now + 1000);
        assert_eq!(out[0].status, AgentStatus::Done);
        assert_eq!(out[0].finished_at, Some(now + 1000));
        let prev: HashMap<_, _> = out.iter().map(|s| (s.id.clone(), s.clone())).collect();

        let out = merge(&prev, vec![], vec![], now + 1000 + DONE_TTL_MS / 2);
        assert_eq!(out.len(), 1);
        let out = merge(&prev, vec![], vec![], now + 1000 + DONE_TTL_MS + 1);
        assert!(out.is_empty());
    }

    #[test]
    fn webhook_overrides_fresher_and_keeps_title() {
        let now = 1_000_000;
        let polled = sess(AgentKind::Claude, "s", AgentStatus::Running, now - 9000, now - 2000);
        let mut pushed = sess(AgentKind::Claude, "s", AgentStatus::Waiting, now - 1000, now - 500);
        pushed.title = String::new();
        pushed.action = "Needs permission".into();
        let out = merge(&HashMap::new(), vec![polled], vec![pushed], now);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].status, AgentStatus::Waiting);
        assert_eq!(out[0].title, "s");
        assert_eq!(out[0].action, "Needs permission");
        assert_eq!(out[0].started_at, now - 9000);
    }

    #[test]
    fn ordering_active_first() {
        let now = 1_000_000;
        let out = merge(
            &HashMap::new(),
            vec![
                sess(AgentKind::Codex, "late", AgentStatus::Running, now - 1000, now),
                sess(AgentKind::T3, "done", AgentStatus::Done, now - 9000, now - 10),
                sess(AgentKind::Claude, "early", AgentStatus::Waiting, now - 5000, now),
            ],
            vec![],
            now,
        );
        let ids: Vec<_> = out.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, vec!["claude:early", "codex:late", "t3:done"]);
    }

    #[test]
    fn duplicate_polled_ids_keep_newest() {
        let now = 1_000_000;
        let out = merge(
            &HashMap::new(),
            vec![
                sess(AgentKind::Claude, "x", AgentStatus::Running, now - 10, now - 100),
                sess(AgentKind::Claude, "x", AgentStatus::Done, now - 10, now - 5),
            ],
            vec![],
            now,
        );
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].status, AgentStatus::Done);
    }
}
