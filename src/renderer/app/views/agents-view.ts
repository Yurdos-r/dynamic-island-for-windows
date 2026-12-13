import { createElement } from "../dom";
import {
  AGENT_BRANDS,
  AGENT_STATUS_LABELS,
  agentElapsedMs,
  agentFolder,
  agentTitle,
  isAgentActive,
  localizeAgentAction
} from "../agents/agent-format";
import { AGENT_ICONS, createAgentGlyph } from "../agents/agent-icons";
import type { AgentKind, AgentSession } from "../../../shared/contracts";

export function createAgentBadge(kind: AgentKind) {
  const brand = AGENT_BRANDS[kind];
  const badge = createElement("span", {
    className: "agent-badge",
    attributes: { role: "img", title: brand.label, "aria-label": brand.label },
    dataset: { agentKind: kind }
  });
  badge.style.setProperty("--agent-bg", AGENT_ICONS[kind].background);
  badge.append(createAgentGlyph(kind));
  return badge;
}

// A time readout the clock updates in place: live spans count from `since`,
// finished ones show a fixed duration.
export function createAgentTime(className: string, sinceMs: number, live: boolean, durationMs: number) {
  return createElement("span", {
    className,
    dataset: {
      agentTime: "true",
      agentSince: String(sinceMs || 0),
      agentLive: live ? "true" : "false",
      agentDuration: String(Math.max(0, durationMs))
    }
  });
}

// Idle capsule: badges · title / current action · elapsed time.
export function buildAgentsCapsule() {
  const capsule = createElement("button", {
    className: "island-layer agents-capsule-layer",
    attributes: { type: "button", "aria-label": "打开 Agent 卡片" },
    dataset: { action: "open-agents" }
  });
  const copy = createElement("span", { className: "agents-capsule-copy" });
  copy.append(
    createElement("strong", { className: "agents-capsule-primary", text: "" }),
    createElement("small", { className: "agents-capsule-secondary", text: "" })
  );
  capsule.append(
    createElement("span", { className: "agents-capsule-badges", attributes: { "aria-hidden": "true" } }),
    copy,
    // Clawd acts out the current state; syncAgentsSurface picks the clip.
    createElement("span", { className: "agents-capsule-clawd", attributes: { "aria-hidden": "true" } }),
    createAgentTime("agents-capsule-time", 0, false, 0)
  );
  return capsule;
}

export function buildAgentsCard() {
  const card = createElement("main", {
    className: "island-layer agents-card-layer",
    attributes: { "aria-label": "Agent 卡片" }
  });
  const header = createElement("header", { className: "agents-card-header" });
  const title = createElement("div", { className: "agents-card-title" });
  title.append(
    createElement("strong", { text: "AI 编程助手" }),
    createElement("small", { className: "agents-card-subtitle", text: "" })
  );
  header.append(title);
  const list = createElement("div", { className: "agents-list", attributes: { role: "list" } });
  const footer = createElement("footer", { className: "agents-card-footer", text: "" });
  card.append(header, list, footer);
  return card;
}

export function createAgentRow(agent: AgentSession, now: number) {
  const row = createElement("article", {
    className: "agent-row",
    attributes: { role: "listitem" },
    dataset: { agentId: agent.id, status: agent.status }
  });
  const copy = createElement("div", { className: "agent-row-copy" });
  copy.append(
    createElement("strong", { className: "agent-row-title", text: agentTitle(agent) }),
    createElement("span", { className: "agent-row-action", text: localizeAgentAction(agent.action, agent.status) })
  );
  const meta = [AGENT_BRANDS[agent.kind].label, agentFolder(agent), agent.model ?? ""].filter(Boolean).join(" · ");
  copy.append(createElement("small", { className: "agent-row-meta", text: meta }));

  const side = createElement("div", { className: "agent-row-side" });
  const live = isAgentActive(agent);
  side.append(
    createElement("span", { className: "agent-status-chip", text: AGENT_STATUS_LABELS[agent.status] }),
    createAgentTime("agent-row-time", agent.startedAt, live, live ? 0 : agentElapsedMs(agent, now))
  );
  row.append(createAgentBadge(agent.kind), copy, side);
  return row;
}
