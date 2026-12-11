import {
  AGENT_KINDS,
  AGENT_STATUSES,
  type AgentKind,
  type AgentSession,
  type AgentSourceHealth,
  type AgentStatus,
  type AgentsSnapshot
} from "../shared/contracts";
import type { LogStartup } from "./logger";
import { asRecord, finiteNumber, type ValueSource } from "./util";

// Fed by island-helper's `agents` topic (collectors from agent-island, see
// native/island-helper/src/agents). The helper already cleans and caps the
// text; this is the trust boundary on the app side, so every field is checked
// again before it reaches the renderer.

export const AGENT_WEBHOOK_PORT = 47890;
const MAX_AGENTS = 32;
const MAX_ID = 200;
const MAX_TITLE = 120;
const MAX_ACTION = 120;
const MAX_CWD = 260;
const MAX_MODEL = 64;
const MAX_DETAIL = 200;

const AGENT_KIND_SET: ReadonlySet<string> = new Set(AGENT_KINDS);
const AGENT_STATUS_SET: ReadonlySet<string> = new Set(AGENT_STATUSES);

function isAgentKind(value: unknown): value is AgentKind {
  return typeof value === "string" && AGENT_KIND_SET.has(value);
}

function isAgentStatus(value: unknown): value is AgentStatus {
  return typeof value === "string" && AGENT_STATUS_SET.has(value);
}

function cleanText(value: unknown, max: number) {
  if (typeof value !== "string") {
    return "";
  }
  // Control characters (\p{Cc}) become spaces, whitespace collapses, length is capped by characters.
  const collapsed = value.replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim();
  const chars = Array.from(collapsed);
  return chars.length <= max ? collapsed : `${chars.slice(0, max - 1).join("")}…`;
}

function optionalText(value: unknown, max: number) {
  const text = cleanText(value, max);
  return text ? text : null;
}

function timestamp(value: unknown) {
  const ms = finiteNumber(value);
  return ms !== undefined && ms > 0 ? Math.round(ms) : 0;
}

export function normalizeAgentSession(value: unknown): AgentSession | undefined {
  const raw = asRecord(value);
  const id = cleanText(raw.id, MAX_ID);
  if (!id || !isAgentKind(raw.kind) || !isAgentStatus(raw.status)) {
    return undefined;
  }
  const finishedAt = timestamp(raw.finishedAt);
  return {
    id,
    kind: raw.kind,
    title: cleanText(raw.title, MAX_TITLE),
    action: cleanText(raw.action, MAX_ACTION),
    status: raw.status,
    startedAt: timestamp(raw.startedAt),
    updatedAt: timestamp(raw.updatedAt),
    finishedAt: finishedAt || null,
    cwd: optionalText(raw.cwd, MAX_CWD),
    model: optionalText(raw.model, MAX_MODEL)
  };
}

function normalizeSourceHealth(value: unknown): AgentSourceHealth | undefined {
  const raw = asRecord(value);
  if (!isAgentKind(raw.kind)) {
    return undefined;
  }
  return { kind: raw.kind, ok: raw.ok === true, detail: cleanText(raw.detail, MAX_DETAIL) };
}

export function createEmptyAgentsSnapshot(available = false, now: number = Date.now()): AgentsSnapshot {
  return { available, agents: [], sources: [], updatedAt: now };
}

export function normalizeAgentsSnapshot(value: unknown, now: number = Date.now()): AgentsSnapshot {
  const raw = asRecord(value);
  const seen = new Set<string>();
  const agents: AgentSession[] = [];
  for (const item of Array.isArray(raw.agents) ? raw.agents : []) {
    const agent = normalizeAgentSession(item);
    if (agent && !seen.has(agent.id)) {
      seen.add(agent.id);
      agents.push(agent);
      if (agents.length >= MAX_AGENTS) {
        break;
      }
    }
  }
  const sources = (Array.isArray(raw.sources) ? raw.sources : [])
    .map(normalizeSourceHealth)
    .filter((source): source is AgentSourceHealth => Boolean(source))
    .slice(0, AGENT_KINDS.length);
  return { available: true, agents, sources, updatedAt: timestamp(raw.updatedAt) || now };
}

export interface AgentMonitorConfig {
  webhookEnabled: boolean;
}

export type AgentConfigureResult = { ok: boolean; webhook?: unknown; error?: string };

interface AgentMonitorOptions {
  source?: ValueSource<unknown>;
  /** Sends `agents.configure` to island-helper. */
  configure?: (payload: Record<string, unknown>) => Promise<AgentConfigureResult>;
  emitSnapshot?: (snapshot: AgentsSnapshot) => void;
  logStartup?: LogStartup;
  now?: () => number;
}

export function agentConfigurePayload(config: AgentMonitorConfig) {
  return { dedupeT3Claude: true, webhookPort: config.webhookEnabled ? AGENT_WEBHOOK_PORT : 0 };
}

export function createAgentMonitor(options: AgentMonitorOptions = {}) {
  const logStartup = options.logStartup ?? (() => {});
  const emitSnapshot = options.emitSnapshot ?? (() => {});
  const now = options.now ?? Date.now;
  const source = options.source;
  let started = false;
  let config: AgentMonitorConfig = { webhookEnabled: false };
  // island-helper starts with defaults after every (re)start, so the config is
  // sent again with the first value after start() or after the helper went down.
  let configured = false;

  function sendConfig() {
    if (!options.configure) {
      return;
    }
    configured = true;
    const payload = agentConfigurePayload(config);
    void options.configure(payload).then((result) => {
      logStartup("agents-configure", { ok: result.ok, webhook: result.webhook ?? result.error });
      if (!result.ok) {
        configured = false;
      }
    });
  }

  function handleValue(value: unknown) {
    if (!configured) {
      sendConfig();
    }
    emitSnapshot(normalizeAgentsSnapshot(value, now()));
  }

  function handleDown() {
    configured = false;
    emitSnapshot(createEmptyAgentsSnapshot(false, now()));
  }

  function start(nextConfig: AgentMonitorConfig) {
    config = { ...nextConfig };
    if (started) {
      return true;
    }
    if (!source) {
      logStartup("agents-unavailable", { reason: "no-native-helper" });
      return false;
    }
    started = true;
    configured = false;
    source.start(handleValue, handleDown);
    return true;
  }

  function reconfigure(nextConfig: AgentMonitorConfig) {
    const changed = nextConfig.webhookEnabled !== config.webhookEnabled;
    config = { ...nextConfig };
    if (started && changed) {
      sendConfig();
    }
  }

  function stop() {
    if (!started) {
      return;
    }
    started = false;
    configured = false;
    source?.stop();
    emitSnapshot(createEmptyAgentsSnapshot(false, now()));
  }

  return { start, stop, reconfigure };
}

export type AgentMonitor = ReturnType<typeof createAgentMonitor>;
