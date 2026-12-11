//! Property tests from agent-island (one per bug fixed upstream, plus the
//! invariants in its docs/INVARIANTS.md). The UI/settings/hit-test properties
//! stay upstream; this keeps the collector, merge and webhook ones. A failure
//! prints `PROP_SEED=<n>` to replay it (`PROP_CASES` runs more).

use std::collections::{HashMap, HashSet};

use serde_json::{json, Value};

use crate::agents::aggregator::merge;
use crate::agents::model::{truncate_chars, AgentKind, AgentSession, AgentStatus};
use crate::agents::prop::{check, Rng};
use crate::agents::sources::DONE_TTL_MS;
use crate::agents::timeutil::{normalize_epoch, parse_ts};
use crate::agents::webhook::{WebhookStore, MAX_ID_CHARS, MAX_SESSIONS};

/// Counterexample found by this suite: `truncate_chars(s, 0)` returned "…".
#[test]
fn truncate_chars_never_exceeds_max() {
    check("truncate_chars", 3000, |r| {
        let v = r.nasty_string(120);
        let max = r.below(90);
        let out = truncate_chars(&v, max);
        let n = out.chars().count();
        assert!(n <= max, "{out:?} ({n}) > {max}");
        assert!(!out.chars().any(char::is_control), "control in {out:?}");
        let no_ctrl: String = v.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
        let collapsed = no_ctrl.split_whitespace().collect::<Vec<_>>().join(" ");
        if collapsed.chars().count() <= max {
            assert_eq!(out, collapsed);
        } else if max > 0 {
            assert!(out.ends_with('…') && n == max);
            let kept: String = collapsed.chars().take(max - 1).collect();
            assert!(out.starts_with(&kept));
        }
    });
}

// ---------------------------------------------------------- timestamps ----

/// Every agent log timestamp goes through `parse_ts`: it must never panic.
/// Counterexample found by this suite: `"-9223372036854775808"` overflowed
/// `i64::abs` (panic in debug builds, garbage in release).
#[test]
fn parse_ts_is_total() {
    let extremes = ["-9223372036854775808", "9223372036854775807", "-1", "0", "99999999999", "100000000000"];
    for e in extremes {
        let _ = parse_ts(e);
    }
    check("parse_ts_total", 5000, |r| {
        let s = match r.below(3) {
            0 => r.nasty_string(40),
            1 => r.range(i64::MIN, i64::MAX).to_string(),
            _ => {
                let mut t = "2026-12-07T06:42:23.6752771+00:00".to_string().into_bytes();
                for _ in 0..r.below(4) {
                    let i = r.below(t.len());
                    t[i] = *r.pick(b"0123456789-+:.TZ x");
                }
                String::from_utf8(t).unwrap()
            }
        };
        let _ = parse_ts(&s);
    });
}

/// Bug: Go/SQLite 7-digit fractions with a space separator didn't parse.
/// Round trip: any instant, written with 0-9 fraction digits, `T` or space,
/// `Z`, a numeric offset or none, parses to that instant (fraction truncated).
#[test]
fn parse_ts_roundtrips_every_layout() {
    use chrono::DateTime;
    check("parse_ts_roundtrip", 3000, |r| {
        let secs = r.range(2 * 86_400, 253_402_000_000);
        let nanos = r.range(0, 999_999_999);
        let digits = r.below(10);
        let off_min = if r.bool() { 0 } else { r.range(-14 * 60, 14 * 60) };
        let local = DateTime::from_timestamp(secs + off_min * 60, 0).unwrap().naive_utc();
        let frac = format!("{nanos:09}");
        let mut s = local.format("%Y-%m-%d").to_string();
        s.push(if r.bool() { 'T' } else { ' ' });
        s.push_str(&local.format("%H:%M:%S").to_string());
        if digits > 0 {
            s.push('.');
            s.push_str(&frac[..digits]);
        }
        match (off_min, r.below(3)) {
            (0, 0) => s.push('Z'),
            (0, 1) => {} // naive: assumed UTC
            (m, _) => s.push_str(&format!("{}{:02}:{:02}", if m < 0 { '-' } else { '+' }, m.abs() / 60, m.abs() % 60)),
        }
        let kept_ms = if digits == 0 {
            0
        } else {
            frac[..digits.min(3)].parse::<i64>().unwrap() * 10i64.pow(3 - digits.min(3) as u32)
        };
        assert_eq!(parse_ts(&s), Some(secs * 1000 + kept_ms), "{s}");
    });
}

#[test]
fn epoch_heuristic_seconds_vs_millis() {
    check("normalize_epoch", 3000, |r| {
        let n = r.range(-99_999_999_999, 99_999_999_999);
        assert_eq!(normalize_epoch(n), n * 1000);
        let m = r.range(100_000_000_000, i64::MAX);
        assert_eq!(normalize_epoch(m), m);
        assert_eq!(normalize_epoch(-m), -m);
    });
}

// ------------------------------------------------------------- webhook ----

fn nasty_value(r: &mut Rng) -> Value {
    match r.below(8) {
        0 => Value::Null,
        1 => json!(r.range(i64::MIN, i64::MAX)),
        2 => json!(r.bool()),
        3 => json!([r.nasty_string(5)]),
        4 => {
            json!({ "command": r.nasty_string(300), "description": r.nasty_string(40), "file_path": r.nasty_string(50) })
        }
        5 => json!(r.nasty_string(2000)),
        _ => json!(r.nasty_string(30)),
    }
}

fn random_event(r: &mut Rng, ids: &[String]) -> Value {
    const EVENTS: &[&str] =
        &["start", "tool", "running", "waiting", "done", "error", "end", "update", "Stop", "dance", ""];
    const HOOKS: &[&str] = &[
        "UserPromptSubmit",
        "PreToolUse",
        "PostToolUse",
        "Notification",
        "PermissionRequest",
        "Stop",
        "SessionEnd",
        "SessionStart",
        "SubagentStop",
        "Bogus",
    ];
    let mut o = serde_json::Map::new();
    if r.below(10) > 0 {
        let id = if r.below(4) == 0 { Value::String(r.ascii_ident(40)) } else { json!(r.pick(ids)) };
        o.insert(r.pick(&["sessionId", "session_id", "id"]).to_string(), id);
    }
    if r.bool() {
        o.insert(
            "agent".into(),
            json!(r.pick(&[
                "claude",
                "codex",
                "t3",
                "gemini",
                "deepseek",
                "dsh",
                "zcode",
                "zocode",
                "Claude-Code",
                "cursor"
            ])),
        );
        o.insert("event".into(), json!(r.pick(EVENTS)));
    } else {
        o.insert("hook_event_name".into(), json!(r.pick(HOOKS)));
    }
    for k in ["title", "task", "prompt", "action", "message", "cwd", "model", "tool_name", "tool_input"] {
        if r.below(3) == 0 {
            o.insert(k.into(), nasty_value(r));
        }
    }
    Value::Object(o)
}

/// Bugs/invariants: pushed events must never crash the server thread, and
/// no client can grow memory or the capsule without bound.
#[test]
fn webhook_store_is_total_and_bounded() {
    check("webhook", 150, |r| {
        let st = WebhookStore::default();
        let ids: Vec<String> = (0..1 + r.below(8)).map(|i| format!("s{i}")).collect();
        let mut now = 1_000_000_000_000i64;
        for _ in 0..r.below(400) {
            now += r.range(0, 120_000);
            let ev = random_event(r, &ids);
            let res = st.apply(&ev, now);
            if let Ok(id) = &res {
                assert!(id.chars().count() <= MAX_ID_CHARS + "antigravity:".len());
            }
            let snap = st.snapshot(now);
            assert!(snap.len() <= MAX_SESSIONS, "{} sessions", snap.len());
            for s in &snap {
                assert!(s.title.chars().count() <= 48, "title {:?}", s.title);
                assert!(!s.title.chars().chain(s.action.chars()).any(char::is_control), "{s:?}");
                assert!(s.action.chars().count() <= 80, "action {:?}", s.action);
                assert!(s.model.as_ref().is_none_or(|m| m.chars().count() <= 64));
                assert!(s.cwd.as_ref().is_none_or(|c| c.chars().count() <= 1024));
                assert!(s.finished_at.is_none_or(|f| now - f <= DONE_TTL_MS));
                assert_eq!(s.status.is_active(), s.finished_at.is_none(), "{s:?}");
            }
        }
    });
}

/// Bug found by this suite: SessionStart / SubagentStop / PreCompact hooks
/// for an unknown session created a phantom "running" agent for 30 minutes.
#[test]
fn bookkeeping_hooks_never_create_agents() {
    check("webhook_ignore", 500, |r| {
        let st = WebhookStore::default();
        for _ in 0..r.below(20) {
            let hook = r.pick(&["SessionStart", "SubagentStop", "PreCompact", "SessionEnd"]);
            let ev = json!({"hook_event_name": hook, "session_id": r.ascii_ident(6), "cwd": r.nasty_string(10)});
            st.apply(&ev, 1_000).unwrap();
        }
        assert!(st.snapshot(1_000).is_empty());
    });
}

/// Distinct ids beyond the cap evict the stalest; the newest always survives.
#[test]
fn webhook_eviction_keeps_newest() {
    let st = WebhookStore::default();
    for i in 0..(MAX_SESSIONS as i64 * 3) {
        let ev = json!({"agent":"codex","sessionId":format!("x{i}"),"event":"running"});
        st.apply(&ev, 1_000 + i).unwrap();
        let snap = st.snapshot(1_000 + i);
        assert!(snap.len() <= MAX_SESSIONS);
        assert!(snap.iter().any(|s| s.id == format!("codex:x{i}")));
    }
}

// ----------------------------------------------------------- aggregator ---

fn random_session(r: &mut Rng, now: i64, ids: &[&str]) -> AgentSession {
    let kind = *r.pick(&[
        AgentKind::Claude,
        AgentKind::Codex,
        AgentKind::T3,
        AgentKind::Antigravity,
        AgentKind::DeepSeek,
        AgentKind::ZCode,
    ]);
    let mut s = AgentSession::new(kind, ids[r.below(ids.len())], "test");
    s.status = *r.pick(&[AgentStatus::Running, AgentStatus::Waiting, AgentStatus::Done, AgentStatus::Error]);
    s.started_at = now - r.range(0, 3_600_000);
    s.updated_at = s.started_at + r.range(0, 3_600_000);
    if !s.status.is_active() {
        s.finished_at = if r.below(8) == 0 { None } else { Some(now - r.range(-1000, 2 * DONE_TTL_MS)) };
    }
    if r.bool() {
        s.title = r.nasty_string(10);
    }
    s
}

/// Merge invariants: unique ids; active first (oldest start first), then
/// finished (newest first); nothing finished longer than the TTL; an agent
/// that was active and vanished is shown as Done at `now`; every polled
/// active agent is shown.
#[test]
fn merge_invariants() {
    check("merge", 3000, |r| {
        let now = 1_800_000_000_000i64;
        let ids = ["a", "b", "c", "d", "e", "f"];
        let gen = |r: &mut Rng| (0..r.below(8)).map(|_| random_session(r, now, &ids)).collect::<Vec<_>>();
        let prev: HashMap<String, AgentSession> = gen(r).into_iter().map(|s| (s.id.clone(), s)).collect();
        let polled = gen(r);
        let pushed = gen(r);
        let out = merge(&prev, polled.clone(), pushed.clone(), now);

        let mut seen = HashSet::new();
        assert!(out.iter().all(|s| seen.insert(s.id.clone())), "duplicate id");
        for w in out.windows(2) {
            let (a, b) = (&w[0], &w[1]);
            assert!(a.status.is_active() || !b.status.is_active(), "finished before active");
            if a.status.is_active() && b.status.is_active() {
                assert!((a.started_at, &a.id) <= (b.started_at, &b.id), "active order");
            }
            if !a.status.is_active() && !b.status.is_active() {
                assert!(a.finished_at >= b.finished_at, "finished order");
            }
        }
        for s in &out {
            if !s.status.is_active() {
                assert!(s.finished_at.is_some_and(|f| now - f <= DONE_TTL_MS), "{s:?}");
            }
        }
        let fresh: HashSet<&String> = polled.iter().chain(pushed.iter()).map(|s| &s.id).collect();
        for (id, old) in &prev {
            if old.status.is_active() && !fresh.contains(id) {
                let s = out.iter().find(|s| &s.id == id).expect("vanished agent dropped");
                assert_eq!((s.status, s.finished_at), (AgentStatus::Done, Some(now)));
            }
        }
        for p in polled.iter().filter(|p| p.status.is_active()) {
            let newest = polled.iter().filter(|q| q.id == p.id).map(|q| q.updated_at).max().unwrap();
            let ties = polled.iter().filter(|q| q.id == p.id && q.updated_at == newest).count();
            if p.updated_at == newest && ties == 1 && !pushed.iter().any(|w| w.id == p.id) {
                assert!(out.iter().any(|s| s.id == p.id), "polled active {} missing", p.id);
            }
        }
        // Feeding the result back in with no new data is stable (no flicker).
        let prev2: HashMap<_, _> = out.iter().map(|s| (s.id.clone(), s.clone())).collect();
        let again = merge(&prev2, out.clone(), vec![], now);
        assert_eq!(again, out);
    });
}

// --------------------------------------------------------------- sqlite ---

/// Bug: read-only SQLite connections created -wal/-shm files in the agents'
/// folders. For any file name and journal mode, opening a quiescent database
/// creates nothing and still reads the data.
#[test]
fn sqlite_open_never_creates_sidecars() {
    use rusqlite::Connection;
    check("sqlite_sidecars", 12, |r| {
        let dir = tempfile::tempdir().unwrap();
        let name: String =
            (0..1 + r.below(10)).map(|_| *r.pick(&['a', ' ', '#', '%', '&', '=', '[', '你', '🔥', '.', '-'])).collect();
        let sub = dir.path().join(format!("d {}", r.ascii_ident(4)));
        std::fs::create_dir_all(&sub).unwrap();
        let p = sub.join(format!("{name}x.db"));
        let rows = r.below(50) as i64;
        {
            let c = Connection::open(&p).unwrap();
            c.pragma_update(None, "journal_mode", *r.pick(&["wal", "delete", "truncate"])).unwrap();
            c.execute_batch("create table t(x)").unwrap();
            for i in 0..rows {
                c.execute("insert into t values (?1)", [i]).unwrap();
            }
        }
        let before: HashSet<_> = std::fs::read_dir(&sub).unwrap().map(|e| e.unwrap().file_name()).collect();
        {
            let c = crate::agents::sources::sqlite::open_read_only(&p).unwrap();
            let n: i64 = c.query_row("select count(*) from t", [], |row| row.get(0)).unwrap();
            assert_eq!(n, rows);
            assert!(c.execute("insert into t values (1)", []).is_err(), "write accepted");
        }
        let after: HashSet<_> = std::fs::read_dir(&sub).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(before, after, "files created next to {name:?}");
    });
}

// --------------------------------------------------------------- claude ---

/// Bug: a long turn's elapsed time reset when its prompt scrolled out of the
/// 512 KB tail window. For any amount of output after the prompt (within the
/// search limit) the turn start is found, and with a previous parse it is
/// carried over without re-reading megabytes.
#[test]
fn claude_turn_start_survives_any_padding() {
    use crate::agents::sources::claude::ClaudeSource;
    use crate::agents::sources::files::FileStamp;
    use std::io::Write;
    check("claude_turn_start", 6, |r| {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.jsonl");
        let mut f = std::io::BufWriter::new(std::fs::File::create(&path).unwrap());
        for _ in 0..r.below(20) {
            writeln!(
                f,
                r#"{{"type":"user","timestamp":"2026-12-07T09:00:00.000Z","message":{{"content":"older turn"}}}}"#
            )
            .unwrap();
            writeln!(f, r#"{{"type":"system","subtype":"stop_hook_summary","timestamp":"2026-12-07T09:00:01.000Z"}}"#)
                .unwrap();
        }
        writeln!(f, r#"{{"type":"user","timestamp":"2026-12-07T10:00:00.000Z","message":{{"content":"long task"}}}}"#)
            .unwrap();
        let filler = "y".repeat(100 + r.below(6000));
        let target = r.range(0, 3 * 1024 * 1024) as usize;
        let mut written = 0;
        let mut i = 0;
        while written < target {
            let line = format!(
                r#"{{"type":"assistant","timestamp":"2026-12-07T10:{:02}:{:02}.000Z","message":{{"stop_reason":"tool_use","content":[{{"type":"tool_use","name":"Bash","input":{{"command":"{filler}"}}}}]}}}}"#,
                1 + (i / 60) % 58,
                i % 60
            );
            written += line.len() + 1;
            writeln!(f, "{line}").unwrap();
            i += 1;
        }
        drop(f);
        let len = std::fs::metadata(&path).unwrap().len();
        let stamp = FileStamp { path: path.clone(), mtime_ms: 0, len };
        let start = parse_ts("2026-12-07T10:00:00.000Z").unwrap();
        let p = ClaudeSource::parse_file(&stamp, None).expect("parsed");
        assert_eq!(p.turn_started, start, "len {len}");
        let mut prev = p.clone();
        prev.turn_started = start - 7;
        let p2 = ClaudeSource::parse_file(&stamp, Some(&prev)).unwrap();
        // Small files are re-read whole (fresh start); big ones carry it over.
        assert!(p2.turn_started == start || p2.turn_started == start - 7);
        // A finished previous parse is a different turn: never inherit its start.
        let mut done = p.clone();
        done.phase = crate::agents::sources::claude::Phase::Done { at: start - 60_000, interrupted: false };
        done.turn_started = start - 120_000;
        assert_eq!(ClaudeSource::parse_file(&stamp, Some(&done)).unwrap().turn_started, start);
    });
}
