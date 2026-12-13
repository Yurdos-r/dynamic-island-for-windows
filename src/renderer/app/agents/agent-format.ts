import type { AgentKind, AgentSession, AgentStatus, AgentsSnapshot } from "../../../shared/contracts";

// Pure helpers for the agent capsule and card (no DOM), covered by
// tests/agents-renderer.test.ts.

export interface AgentBrand {
  label: string;
  /** Brand accent (the badge icons themselves live in agent-icons.ts). */
  color: string;
}

export const AGENT_BRANDS: Readonly<Record<AgentKind, AgentBrand>> = Object.freeze({
  claude: { label: "Claude Code", color: "#d97757" },
  codex: { label: "Codex", color: "#e8e8ea" },
  t3: { label: "T3 Code", color: "#a38bff" },
  antigravity: { label: "Antigravity", color: "#5b9bff" },
  deepseek: { label: "DeepSeek", color: "#4d6bfe" },
  zcode: { label: "ZCode", color: "#2dd4bf" }
});

export const AGENT_STATUS_LABELS: Readonly<Record<AgentStatus, string>> = Object.freeze({
  running: "运行中",
  waiting: "等你确认",
  done: "已完成",
  error: "已中断"
});

// The collectors write English status words; tool summaries ("Bash · cargo
// test") are left as they are.
const ACTION_LABELS: ReadonlyArray<[string, string]> = [
  ["Waiting for approval", "等你批准"],
  ["Waiting for input", "等你回复"],
  ["Waiting for you", "等你回复"],
  ["Needs permission", "需要授权"],
  ["Thinking", "思考中"],
  ["Writing", "输出中"],
  ["Retrying", "重试中"],
  ["Running", "运行中"],
  ["Finished", "已完成"],
  ["Done", "已完成"],
  ["Interrupted", "已中断"],
  ["Cancelled", "已取消"],
  ["Error", "出错"]
];

export function localizeAgentAction(action: string, status: AgentStatus) {
  const text = action.trim();
  if (!text) {
    return AGENT_STATUS_LABELS[status];
  }
  for (const [english, chinese] of ACTION_LABELS) {
    if (text === english) {
      return chinese;
    }
    if (text.startsWith(`${english} · `)) {
      return `${chinese}${text.slice(english.length)}`;
    }
  }
  return text;
}

export function isAgentActive(agent: Pick<AgentSession, "status">) {
  return agent.status === "running" || agent.status === "waiting";
}

/** What Clawd acts out: the status, with a running agent split into working and thinking. */
export type AgentMood = "running" | "thinking" | "waiting" | "done" | "error";

export function agentMood(agent: Pick<AgentSession, "status" | "action">): AgentMood {
  if (agent.status !== "running") {
    return agent.status;
  }
  return /^(Thinking|Writing)\b/.test(agent.action.trim()) ? "thinking" : "running";
}

/** `m:ss` under an hour, `h:mm:ss` above; negative or unknown spans are 0:00. */
export function formatAgentDuration(ms: number) {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const ss = seconds.toString().padStart(2, "0");
  return hours > 0 ? `${hours}:${minutes.toString().padStart(2, "0")}:${ss}` : `${minutes}:${ss}`;
}

/** Elapsed time of one agent: live while active, the final duration once finished. */
export function agentElapsedMs(agent: AgentSession, now: number) {
  if (!agent.startedAt) {
    return 0;
  }
  const end = isAgentActive(agent) ? now : agent.finishedAt || agent.updatedAt || now;
  return Math.max(0, end - agent.startedAt);
}

export function agentTitle(agent: AgentSession) {
  if (agent.title) {
    return agent.title;
  }
  const folder = agent.cwd?.split(/[\\/]/).filter(Boolean).pop();
  return folder || AGENT_BRANDS[agent.kind].label;
}

export function agentFolder(agent: AgentSession) {
  return agent.cwd?.split(/[\\/]/).filter(Boolean).pop() || "";
}

export interface AgentCapsuleSummary {
  /** none: nothing to show; single/multi: active agents; done: only finished ones. */
  kind: "none" | "single" | "multi" | "done";
  status: AgentStatus;
  mood: AgentMood;
  primary: string;
  secondary: string;
  /** Kinds of the agents shown as badges (at most 3, deduplicated, in list order). */
  badges: AgentKind[];
  /** For the clock: start of the shown span (0 = none), and whether it still runs. */
  sinceMs: number;
  live: boolean;
  /** Fixed duration for a finished summary. */
  durationMs: number;
}

const EMPTY_SUMMARY: AgentCapsuleSummary = {
  kind: "none",
  status: "done",
  mood: "done",
  primary: "",
  secondary: "",
  badges: [],
  sinceMs: 0,
  live: false,
  durationMs: 0
};

function uniqueKinds(agents: AgentSession[]) {
  return [...new Set(agents.map((agent) => agent.kind))].slice(0, 3);
}

export function summarizeAgents(snapshot: AgentsSnapshot | undefined): AgentCapsuleSummary {
  const agents = snapshot?.agents ?? [];
  if (agents.length === 0) {
    return EMPTY_SUMMARY;
  }

  const active = agents.filter(isAgentActive);
  const waiting = active.filter((agent) => agent.status === "waiting");

  if (active.length === 1) {
    const agent = active[0];
    return {
      kind: "single",
      status: agent.status,
      mood: agentMood(agent),
      primary: agentTitle(agent),
      secondary: localizeAgentAction(agent.action, agent.status),
      badges: [agent.kind],
      sinceMs: agent.startedAt,
      live: true,
      durationMs: 0
    };
  }

  if (active.length > 1) {
    const starts = active.map((agent) => agent.startedAt).filter((start) => start > 0);
    const lead = waiting[0] ?? active[0];
    return {
      kind: "multi",
      status: waiting.length > 0 ? "waiting" : "running",
      mood: waiting.length > 0 ? "waiting" : agentMood(lead),
      primary: `${active.length} 个 Agent`,
      secondary:
        waiting.length > 0
          ? `${waiting.length} 个等你确认 · ${agentTitle(lead)}`
          : `${agentTitle(lead)} · ${localizeAgentAction(lead.action, lead.status)}`,
      badges: uniqueKinds(active),
      sinceMs: starts.length > 0 ? Math.min(...starts) : 0,
      live: true,
      durationMs: 0
    };
  }

  // Only recently finished agents (the helper keeps them ~90 s): the newest one.
  const latest = agents[0];
  return {
    kind: "done",
    status: latest.status,
    mood: agentMood(latest),
    primary: agentTitle(latest),
    secondary: AGENT_STATUS_LABELS[latest.status],
    badges: [latest.kind],
    sinceMs: latest.startedAt,
    live: false,
    durationMs: agentElapsedMs(latest, latest.finishedAt || latest.updatedAt)
  };
}

export function agentsHeaderSubtitle(snapshot: AgentsSnapshot | undefined) {
  const agents = snapshot?.agents ?? [];
  const running = agents.filter((agent) => agent.status === "running").length;
  const waiting = agents.filter((agent) => agent.status === "waiting").length;
  const finished = agents.length - running - waiting;
  const parts = [];
  if (running) parts.push(`${running} 个运行中`);
  if (waiting) parts.push(`${waiting} 个等你确认`);
  if (finished) parts.push(`${finished} 个刚结束`);
  return parts.join(" · ") || "暂无任务";
}

/** Footer line: which agents were found on this machine. */
export function agentsSourcesLine(snapshot: AgentsSnapshot | undefined) {
  const found = (snapshot?.sources ?? []).filter((source) => source.ok).map((source) => AGENT_BRANDS[source.kind].label);
  return found.length > 0 ? `已检测：${found.join(" · ")}` : "未检测到 Agent 数据";
}

/** Changes only when what the list rows show changes (not on every clock tick). */
export function agentsListKey(snapshot: AgentsSnapshot | undefined) {
  return (snapshot?.agents ?? [])
    .map((agent) =>
      [agent.id, agent.status, agent.title, agent.action, agent.cwd ?? "", agent.model ?? "", agent.startedAt, agent.finishedAt ?? 0].join("\u0001")
    )
    .join("\u0002");
}
