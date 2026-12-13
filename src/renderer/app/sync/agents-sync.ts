import { setDataset, setTextContent } from "../dom";
import { agentsHeaderSubtitle, agentsListKey, agentsSourcesLine, formatAgentDuration, summarizeAgents } from "../agents/agent-format";
import { clawdClipFor, clawdSize, type ClawdClip } from "../agents/agent-icons";
import type { AgentMood } from "../agents/agent-format";
import { createAgentBadge, createAgentRow } from "../views/agents-view";
import type { ViewSyncContext } from "./view-sync-context";

// Swaps Clawd's clip only when the clip or the display scale changes, so the
// GIF is not restarted on every sync.
function syncClawd(box: HTMLElement, mood: AgentMood, clip: ClawdClip) {
  const ratio = window.devicePixelRatio || 1;
  const key = `${clip.id}@${ratio}`;
  if (box.dataset.renderKey === key) {
    return;
  }
  box.dataset.renderKey = key;
  box.dataset.mood = mood;
  const size = clawdSize(clip, ratio);
  box.title = clip.label;
  box.style.width = `${size.width}px`;
  box.style.height = `${size.boxHeight}px`;
  let image = box.querySelector("img");
  if (!image) {
    image = document.createElement("img");
    image.alt = "";
    image.draggable = false;
    box.append(image);
  }
  image.src = clip.src;
  image.style.width = `${size.width}px`;
  image.style.height = `${size.height}px`;
}

/** Rewrites every agent time readout; the clock calls this once a second. */
export function updateAgentTimes(root: ParentNode, now: number) {
  root.querySelectorAll<HTMLElement>('[data-agent-time="true"]').forEach((element) => {
    const since = Number(element.dataset.agentSince) || 0;
    const live = element.dataset.agentLive === "true";
    const text = live ? (since > 0 ? formatAgentDuration(now - since) : "") : formatAgentDuration(Number(element.dataset.agentDuration) || 0);
    setTextContent(element, text);
  });
}

export function syncAgentsSurface(context: ViewSyncContext) {
  const app = context.app;
  const snapshot = context.agentsSnapshot;
  const summary = summarizeAgents(snapshot);

  const capsule = app.querySelector<HTMLElement>(".agents-capsule-layer");
  if (capsule) {
    setDataset(capsule, { summary: summary.kind, status: summary.status });
    const badges = capsule.querySelector<HTMLElement>(".agents-capsule-badges");
    const badgeKey = summary.badges.join(",");
    if (badges && badges.dataset.renderKey !== badgeKey) {
      badges.dataset.renderKey = badgeKey;
      badges.replaceChildren(...summary.badges.map(createAgentBadge));
    }
    const clawd = capsule.querySelector<HTMLElement>(".agents-capsule-clawd");
    if (clawd && summary.kind !== "none") {
      syncClawd(clawd, summary.mood, clawdClipFor(summary.mood, context.clawdWork));
    }
    const primary = capsule.querySelector(".agents-capsule-primary");
    const secondary = capsule.querySelector(".agents-capsule-secondary");
    if (primary) setTextContent(primary, summary.primary);
    if (secondary) setTextContent(secondary, summary.secondary);
    const time = capsule.querySelector<HTMLElement>(".agents-capsule-time");
    if (time) {
      setDataset(time, {
        agentSince: String(summary.sinceMs),
        agentLive: summary.live ? "true" : "false",
        agentDuration: String(summary.durationMs)
      });
    }
  }

  const card = app.querySelector<HTMLElement>(".agents-card-layer");
  if (card) {
    const subtitle = card.querySelector(".agents-card-subtitle");
    const footer = card.querySelector(".agents-card-footer");
    if (subtitle) setTextContent(subtitle, agentsHeaderSubtitle(snapshot));
    if (footer) setTextContent(footer, agentsSourcesLine(snapshot));
    const list = card.querySelector<HTMLElement>(".agents-list");
    const key = agentsListKey(snapshot);
    if (list && list.dataset.renderKey !== key) {
      list.dataset.renderKey = key;
      const now = Date.now();
      list.replaceChildren(...(snapshot?.agents ?? []).map((agent) => createAgentRow(agent, now)));
    }
  }

  updateAgentTimes(app, Date.now());
}
