# Agent monitor

The island shows what the AI coding agents on this machine are doing: Claude Code, Codex, T3 Code,
Antigravity, DeepSeek Harness and ZCode. It is on by default and can be turned off in
**设置 → Agent → Agent 状态**.

The collectors, the merge step and the webhook come from
[agent-island](https://github.com/Catabaka/agent-island) v0.2.0 (MIT). They run inside `island-helper.exe` as
the `agents` topic (`native/island-helper/src/agents/`, license in `LICENSE-agent-island` there); the UI was
rewritten for this app.

## What you see

- **Idle capsule.** When no music or privacy capsule is showing, the idle capsule shows the agents instead of the
  system readings:
  - one active agent: its badge, task title, current action and elapsed time;
  - several: stacked badges, "N 个 Agent" and the one waiting for you, if any;
  - only finished ones (kept for 90 s): the latest one with its final duration.
  The status light is green while running, amber when an agent waits for you (a permission prompt or a question),
  blue when done and red when interrupted.
- **Agent card.** Click the capsule, or scroll to it in the card pager while music plays. One row per agent:
  title, current action, `agent · folder · model`, status and time. The footer lists the agents found on this
  machine. Click anywhere to close.

## Data sources (read-only)

| Agent | Source |
|---|---|
| Claude Code | tail of the newest `~/.claude/projects/*/*.jsonl` |
| Codex | tail of the newest `~/.codex/sessions/**/rollout-*.jsonl`, names from `session_index.jsonl` |
| T3 Code | `~/.t3/userdata/statev2.sqlite` |
| Antigravity | `~/.gemini/antigravity{,-cli}/conversation_summaries.db` |
| DeepSeek Harness | `~/.dsh/sessions/*/*/session.v4.jsonl.zstd` + `storages/session_projcache` |
| ZCode | `~/.zcode/cli/db/db.sqlite` + `~/.zcode/v2/tasks-index.sqlite` |

Nothing is ever written to these folders. SQLite databases are opened read-only with `PRAGMA query_only`, and
with `immutable=1` when no `-wal`/`-shm` files exist, so not even those get created. Logs are opened read-only and
only their last 512 KB is read; results are cached by file size and modification time, so an unchanged source
costs one `stat` per poll.

Claude Code sessions started by T3 Code are hidden, since T3 already reports them.

## Cost

The `agents` topic only runs while the monitor is on. Then the helper polls every 1.5 s, and the renderer updates
the time readouts once a second, only while a running agent is on screen. Measured on the dev machine with two
running Claude Code sessions, 30 s windows with no interaction: about +0.5–0.9 % of one core for the whole app
(renderer +0.3–0.4 %, helper +0.1–0.2 %). The SQLite and zstd code adds about 1.4 MB to `island-helper.exe`.

## Privacy

Task titles are usually your first prompt. They stay on this machine, but the idle capsule shows them at the top
of the screen; turn the monitor off before recording or sharing your screen if that matters.

## Optional push events (webhook)

Polling is enough for everything above. Pushed events add instant updates and a reliable "waiting" state when
Claude Code asks for permission. Enable **设置 → Agent → 接收 Hook 推送**; the helper then listens on
`127.0.0.1:47890`:

```
POST http://127.0.0.1:47890/api/event
GET  http://127.0.0.1:47890/api/health
```

- Loopback only. Requests with an `Origin` header (web pages) are refused, bodies are capped at 256 KB, and
  each connection gets exactly one answer and is closed.
- There is no token: any local program can post events, so a malicious one could show fake agents. It cannot read
  anything back; upstream's `GET /api/snapshot` is not served here.
- The port closes as soon as the setting or the monitor is turned off.

The app never edits your agent configuration. To forward Claude Code hooks, add this to your own
`~/.claude/settings.json` (merge with hooks you already have; replace the path with this repository's location):

```json
{
  "hooks": {
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "node E:/path/to/dynamic-island-for-windows/scripts/agent-hook.mjs" }] }],
    "PreToolUse":       [{ "matcher": "*", "hooks": [{ "type": "command", "command": "node E:/path/to/dynamic-island-for-windows/scripts/agent-hook.mjs" }] }],
    "PostToolUse":      [{ "matcher": "*", "hooks": [{ "type": "command", "command": "node E:/path/to/dynamic-island-for-windows/scripts/agent-hook.mjs" }] }],
    "Notification":     [{ "hooks": [{ "type": "command", "command": "node E:/path/to/dynamic-island-for-windows/scripts/agent-hook.mjs" }] }],
    "Stop":             [{ "hooks": [{ "type": "command", "command": "node E:/path/to/dynamic-island-for-windows/scripts/agent-hook.mjs" }] }],
    "SessionEnd":       [{ "hooks": [{ "type": "command", "command": "node E:/path/to/dynamic-island-for-windows/scripts/agent-hook.mjs" }] }]
  }
}
```

Each hook starts a short `node` process (Claude Code runs it, not the island), and `PreToolUse`/`PostToolUse`
fire on every tool call. If that is too much, keep only `Notification` and `Stop`: those carry the "waiting" and
"done" moments that polling sees last.

Other tools can post the generic shape:

```json
{ "agent": "codex", "sessionId": "abc", "event": "start|tool|waiting|done|error|end", "title": "…", "action": "…" }
```

## Settings and protocol

- `ui-settings.json`: `agentMonitorEnabled` (default `true`), `agentWebhookEnabled` (default `false`).
- island-helper: topic `agents`, command `agents.configure` — see `native/island-helper/README.md`.
