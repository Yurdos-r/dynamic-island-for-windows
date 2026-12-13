import { describe, expect, it } from "vitest";
import {
  agentElapsedMs,
  agentsHeaderSubtitle,
  agentsListKey,
  agentsSourcesLine,
  agentTitle,
  formatAgentDuration,
  agentMood,
  localizeAgentAction,
  summarizeAgents
} from "../src/renderer/app/agents/agent-format";
import {
  AGENT_ICONS,
  CLAWD_CATALOG,
  CLAWD_MOODS,
  DEFAULT_CLAWD_WORK,
  clawdCellPx,
  clawdClipFor,
  clawdClipsFor,
  clawdSize,
  normalizeClawdWork
} from "../src/renderer/app/agents/agent-icons";
import { AGENT_KINDS } from "../src/shared/contracts";
import { getAvailableCardModesForState, isCardMode, resolveRendererModeForMediaState } from "../src/renderer/app/controllers/mode-controller";
import type { AgentSession, AgentsSnapshot } from "../src/shared/contracts";

function agent(overrides: Partial<AgentSession>): AgentSession {
  return {
    id: "claude:1",
    kind: "claude",
    title: "Fix the build",
    action: "Thinking",
    status: "running",
    startedAt: 10_000,
    updatedAt: 20_000,
    finishedAt: null,
    cwd: "E:\\Agent\\demo",
    model: null,
    ...overrides
  };
}

function snapshot(agents: AgentSession[]): AgentsSnapshot {
  return { available: true, agents, sources: [], updatedAt: 0 };
}

describe("agent formatting", () => {
  it("formats durations", () => {
    expect(formatAgentDuration(0)).toBe("0:00");
    expect(formatAgentDuration(-5)).toBe("0:00");
    expect(formatAgentDuration(Number.NaN)).toBe("0:00");
    expect(formatAgentDuration(65_999)).toBe("1:05");
    expect(formatAgentDuration(3_600_000 + 61_000)).toBe("1:01:01");
  });

  it("localizes status words and keeps tool summaries", () => {
    expect(localizeAgentAction("Thinking", "running")).toBe("思考中");
    expect(localizeAgentAction("Waiting for approval · pwsh", "waiting")).toBe("等你批准 · pwsh");
    expect(localizeAgentAction("Bash · cargo test", "running")).toBe("Bash · cargo test");
    expect(localizeAgentAction("Thinking hard", "running")).toBe("Thinking hard");
    expect(localizeAgentAction("  ", "waiting")).toBe("等你确认");
  });

  it("falls back to the folder, then the brand, for untitled agents", () => {
    expect(agentTitle(agent({ title: "" }))).toBe("demo");
    expect(agentTitle(agent({ title: "", cwd: null, kind: "codex" }))).toBe("Codex");
  });

  it("counts elapsed time live while active and fixed once finished", () => {
    expect(agentElapsedMs(agent({}), 70_000)).toBe(60_000);
    expect(agentElapsedMs(agent({ status: "done", finishedAt: 40_000 }), 999_999)).toBe(30_000);
    expect(agentElapsedMs(agent({ startedAt: 0 }), 70_000)).toBe(0);
  });
});

describe("agent capsule summary", () => {
  it("is empty without agents", () => {
    expect(summarizeAgents(snapshot([])).kind).toBe("none");
    expect(summarizeAgents(undefined).kind).toBe("none");
  });

  it("shows one active agent with its action", () => {
    const summary = summarizeAgents(snapshot([agent({}), agent({ id: "codex:2", kind: "codex", status: "done", finishedAt: 30_000 })]));
    expect(summary).toMatchObject({ kind: "single", status: "running", primary: "Fix the build", secondary: "思考中", badges: ["claude"], sinceMs: 10_000, live: true });
  });

  it("puts a waiting agent first when several run", () => {
    const summary = summarizeAgents(
      snapshot([
        agent({ startedAt: 5_000 }),
        agent({ id: "codex:2", kind: "codex", title: "Review", status: "waiting", startedAt: 8_000 }),
        agent({ id: "claude:3", startedAt: 9_000 })
      ])
    );
    expect(summary).toMatchObject({ kind: "multi", status: "waiting", primary: "3 个 Agent", secondary: "1 个等你确认 · Review", sinceMs: 5_000 });
    expect(summary.badges).toEqual(["claude", "codex"]);
  });

  it("shows the latest finished agent with a fixed duration", () => {
    const summary = summarizeAgents(snapshot([agent({ status: "error", finishedAt: 25_000 })]));
    expect(summary).toMatchObject({ kind: "done", status: "error", secondary: "已中断", live: false, durationMs: 15_000 });
  });

  it("gives Clawd a mood: thinking or working, waiting first when several run", () => {
    expect(agentMood(agent({ action: "Thinking" }))).toBe("thinking");
    expect(agentMood(agent({ action: "Writing" }))).toBe("thinking");
    expect(agentMood(agent({ action: "Bash · npm test" }))).toBe("running");
    expect(agentMood(agent({ status: "waiting" }))).toBe("waiting");
    expect(summarizeAgents(snapshot([agent({})])).mood).toBe("thinking");
    expect(summarizeAgents(snapshot([agent({ action: "Edit" }), agent({ id: "x:2", status: "waiting" })])).mood).toBe("waiting");
    expect(summarizeAgents(snapshot([agent({ status: "error", finishedAt: 1 })])).mood).toBe("error");
  });

  it("builds the header, footer and a list key that ignores time", () => {
    const list = snapshot([agent({}), agent({ id: "x:2", status: "waiting" }), agent({ id: "x:3", status: "done", finishedAt: 1 })]);
    expect(agentsHeaderSubtitle(list)).toBe("1 个运行中 · 1 个等你确认 · 1 个刚结束");
    expect(agentsHeaderSubtitle(snapshot([]))).toBe("暂无任务");
    expect(agentsSourcesLine({ ...list, sources: [{ kind: "claude", ok: true, detail: "" }, { kind: "codex", ok: false, detail: "" }] })).toBe("已检测：Claude Code");
    expect(agentsSourcesLine(list)).toBe("未检测到 Agent 数据");
    const later = { ...list, agents: list.agents.map((a) => ({ ...a, updatedAt: a.updatedAt + 5 })) };
    expect(agentsListKey(later)).toBe(agentsListKey(list));
    expect(agentsListKey(snapshot([agent({ action: "Writing" })]))).not.toBe(agentsListKey(snapshot([agent({})])));
  });
});

describe("agents card mode", () => {
  const base = { hasClipboardCard: true, hasMusicCard: true, hasPrivacyIsland: false, hasAgentsCard: true, hasSystemCard: true, systemMediaActive: true };

  it("sits between privacy and clipboard in the pager", () => {
    expect(getAvailableCardModesForState(base)).toEqual(["expanded", "agents", "clipboard"]);
    expect(getAvailableCardModesForState({ ...base, hasAgentsCard: false })).toEqual(["expanded", "clipboard"]);
  });

  it("is a card that media state does not override", () => {
    expect(isCardMode("agents")).toBe(true);
    expect(resolveRendererModeForMediaState("agents", { privacyActive: false, systemMediaActive: false })).toBe("agents");
  });
});

describe("agent icons and Clawd", () => {
  it("has an icon for every agent kind and 4-6 clips for every mood", () => {
    for (const kind of AGENT_KINDS) {
      expect(AGENT_ICONS[kind].background).toMatch(/^#/);
    }
    expect(CLAWD_CATALOG).toHaveLength(25);
    expect(new Set(CLAWD_CATALOG.map((clip) => clip.id)).size).toBe(25);
    for (const mood of CLAWD_MOODS) {
      const clips = clawdClipsFor(mood);
      expect(clips.length).toBeGreaterThanOrEqual(4);
      expect(clips.length).toBeLessThanOrEqual(6);
      expect(clips.map((clip) => clip.id)).toContain(DEFAULT_CLAWD_WORK[mood]);
    }
  });

  it("plays the chosen clip, falling back to the default for an unknown or wrong-state id", () => {
    expect(clawdClipFor("running", { running: "wrench" }).id).toBe("wrench");
    expect(clawdClipFor("running", { running: "victory" }).id).toBe("laptop");
    expect(clawdClipFor("waiting", { waiting: "nope" }).id).toBe("hourglass");
    expect(clawdClipFor("done").id).toBe("happy_skip");
  });

  it("normalizes a stored set", () => {
    expect(normalizeClawdWork(undefined)).toEqual(DEFAULT_CLAWD_WORK);
    expect(normalizeClawdWork("junk")).toEqual(DEFAULT_CLAWD_WORK);
    expect(normalizeClawdWork({ done: "lgtm", error: "sob", running: 5, thinking: "lgtm", extra: "x" })).toEqual({
      ...DEFAULT_CLAWD_WORK,
      done: "lgtm",
      error: "sob"
    });
  });

  it("maps each art pixel to whole screen pixels", () => {
    for (const ratio of [1, 1.25, 1.5, 1.75, 2, 2.5]) {
      const devicePixels = clawdCellPx(ratio) * ratio;
      expect(Math.abs(devicePixels - Math.round(devicePixels))).toBeLessThan(1e-9);
      expect(devicePixels).toBeGreaterThanOrEqual(1);
    }
    expect(clawdCellPx(1)).toBe(1);
    expect(clawdCellPx(1.5)).toBeCloseTo(2 / 1.5);
    expect(clawdCellPx(Number.NaN)).toBe(1);
  });

  it("caps the box so tall clips fit the capsule", () => {
    const size = clawdSize(clawdClipFor("running"), 1.5);
    expect(size.height).toBeCloseTo(34 * (2 / 1.5));
    expect(size.boxHeight).toBe(32);
    expect(clawdSize(clawdClipFor("done"), 1).boxHeight).toBe(23);
  });
});
