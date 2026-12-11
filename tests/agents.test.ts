import { describe, expect, it, vi } from "vitest";
import {
  AGENT_WEBHOOK_PORT,
  agentConfigurePayload,
  createAgentMonitor,
  normalizeAgentSession,
  normalizeAgentsSnapshot
} from "../src/main/agents";
import type { AgentsSnapshot } from "../src/shared/contracts";

const session = {
  id: "claude:abc",
  kind: "claude",
  title: "Fix the build",
  action: "Bash · cargo test",
  status: "running",
  startedAt: 1000,
  updatedAt: 2000,
  finishedAt: null,
  cwd: "E:\\Agent\\x",
  model: "claude-opus-5-5",
  source: "jsonl"
};

describe("agents snapshot normalizer", () => {
  it("keeps the documented fields and drops the rest", () => {
    expect(normalizeAgentSession(session)).toEqual({
      id: "claude:abc",
      kind: "claude",
      title: "Fix the build",
      action: "Bash · cargo test",
      status: "running",
      startedAt: 1000,
      updatedAt: 2000,
      finishedAt: null,
      cwd: "E:\\Agent\\x",
      model: "claude-opus-5-5"
    });
  });

  it("rejects unknown kinds and statuses, and empty ids", () => {
    expect(normalizeAgentSession({ ...session, kind: "cursor" })).toBeUndefined();
    expect(normalizeAgentSession({ ...session, status: "sleeping" })).toBeUndefined();
    expect(normalizeAgentSession({ ...session, id: "  " })).toBeUndefined();
    expect(normalizeAgentSession(null)).toBeUndefined();
  });

  it("cleans and caps untrusted text", () => {
    const agent = normalizeAgentSession({ ...session, title: "a\u0000\n  b\t", action: "x".repeat(500), cwd: 5, model: "" })!;
    expect(agent.title).toBe("a b");
    expect(Array.from(agent.action)).toHaveLength(120);
    expect(agent.action.endsWith("…")).toBe(true);
    expect(agent.cwd).toBeNull();
    expect(agent.model).toBeNull();
  });

  it("coerces timestamps and de-duplicates ids", () => {
    const snapshot = normalizeAgentsSnapshot(
      {
        agents: [
          { ...session, startedAt: "soon", finishedAt: 3000.4 },
          { ...session, title: "duplicate" },
          { ...session, id: "codex:x", kind: "codex", status: "waiting" }
        ],
        sources: [{ kind: "claude", ok: true, detail: "1 active" }, { kind: "nope", ok: true }],
        updatedAt: 42
      },
      99
    );
    expect(snapshot.available).toBe(true);
    expect(snapshot.agents.map((a) => a.id)).toEqual(["claude:abc", "codex:x"]);
    expect(snapshot.agents[0]).toMatchObject({ startedAt: 0, finishedAt: 3000 });
    expect(snapshot.sources).toEqual([{ kind: "claude", ok: true, detail: "1 active" }]);
    expect(snapshot.updatedAt).toBe(42);
    expect(normalizeAgentsSnapshot("garbage", 7)).toEqual({ available: true, agents: [], sources: [], updatedAt: 7 });
  });
});

function fakeSource() {
  const calls = { start: 0, stop: 0 };
  let onValue: ((value: unknown) => void) | undefined;
  let onDown: (() => void) | undefined;
  return {
    calls,
    source: {
      start(next: (value: unknown) => void, down?: () => void) {
        calls.start += 1;
        onValue = next;
        onDown = down;
        return true;
      },
      stop() {
        calls.stop += 1;
      }
    },
    push: (value: unknown) => onValue?.(value),
    down: () => onDown?.()
  };
}

describe("agent monitor", () => {
  it("sends its config with the first value and again after the helper restarts", async () => {
    const fake = fakeSource();
    const configure = vi.fn(async () => ({ ok: true }));
    const snapshots: AgentsSnapshot[] = [];
    const monitor = createAgentMonitor({ source: fake.source, configure, emitSnapshot: (s) => snapshots.push(s), now: () => 5 });

    expect(monitor.start({ webhookEnabled: true })).toBe(true);
    expect(monitor.start({ webhookEnabled: true })).toBe(true);
    expect(fake.calls.start).toBe(1);
    expect(configure).not.toHaveBeenCalled();

    fake.push({ agents: [session] });
    fake.push({ agents: [] });
    expect(configure).toHaveBeenCalledTimes(1);
    expect(configure).toHaveBeenLastCalledWith({ dedupeT3Claude: true, webhookPort: AGENT_WEBHOOK_PORT });
    expect(snapshots.map((s) => s.agents.length)).toEqual([1, 0]);

    fake.down();
    expect(snapshots.at(-1)).toEqual({ available: false, agents: [], sources: [], updatedAt: 5 });
    fake.push({ agents: [] });
    expect(configure).toHaveBeenCalledTimes(2);
  });

  it("re-sends the config only when the webhook setting changes, and clears on stop", () => {
    const fake = fakeSource();
    const configure = vi.fn(async () => ({ ok: true }));
    const snapshots: AgentsSnapshot[] = [];
    const monitor = createAgentMonitor({ source: fake.source, configure, emitSnapshot: (s) => snapshots.push(s) });
    monitor.start({ webhookEnabled: false });
    fake.push({});
    monitor.reconfigure({ webhookEnabled: false });
    expect(configure).toHaveBeenCalledTimes(1);
    monitor.reconfigure({ webhookEnabled: true });
    expect(configure).toHaveBeenCalledTimes(2);
    expect(configure).toHaveBeenLastCalledWith(agentConfigurePayload({ webhookEnabled: true }));

    monitor.stop();
    monitor.stop();
    expect(fake.calls.stop).toBe(1);
    expect(snapshots.at(-1)?.available).toBe(false);
  });

  it("reports unavailable without island-helper", () => {
    const logStartup = vi.fn();
    expect(createAgentMonitor({ logStartup }).start({ webhookEnabled: false })).toBe(false);
    expect(logStartup).toHaveBeenCalledWith("agents-unavailable", { reason: "no-native-helper" });
  });
});
