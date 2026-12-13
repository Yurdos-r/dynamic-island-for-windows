import { clawdClipsFor, clawdSize } from "../agents/agent-icons";
import { createElement, setAttr } from "../dom";
import type { ViewSyncContext } from "./view-sync-context";

function setChecked(element: Element, checked: boolean) {
  setAttr(element, "aria-checked", checked ? "true" : "false");
}

export function syncSettingsSurface(context: ViewSyncContext) {
  context.app.querySelectorAll<HTMLButtonElement>('.settings-option[data-action="set-glass"]').forEach((option) => {
    setChecked(option, option.dataset.glass === context.glassStyle);
  });
  context.app.querySelectorAll<HTMLButtonElement>(".settings-intensity-option").forEach((option) => {
    setChecked(option, option.dataset.intensity === context.glassIntensity);
  });
  context.app.querySelectorAll<HTMLButtonElement>('.settings-option[data-action="set-layout"]').forEach((option) => {
    setChecked(option, option.dataset.layout === context.layout);
  });
  context.app.querySelectorAll<HTMLButtonElement>('[data-action="toggle-system-monitor"]').forEach((toggle) => {
    setChecked(toggle, context.systemMonitorEnabled);
  });
  context.app.querySelectorAll<HTMLButtonElement>('[data-action="toggle-system-argus"]').forEach((toggle) => {
    setChecked(toggle, context.systemArgusEnabled);
    toggle.disabled = !context.systemMonitorEnabled;
  });
  context.app.querySelectorAll<HTMLButtonElement>('[data-action="toggle-keyboard-lock-hints"]').forEach((toggle) => {
    setChecked(toggle, context.keyboardLockHintsEnabled);
  });
  context.app.querySelectorAll<HTMLButtonElement>('[data-action="toggle-startup"]').forEach((toggle) => {
    setChecked(toggle, context.startupEnabled);
  });
  context.app.querySelectorAll<HTMLButtonElement>('[data-action="toggle-agent-monitor"]').forEach((toggle) => {
    setChecked(toggle, context.agentMonitorEnabled);
  });
  context.app.querySelectorAll<HTMLButtonElement>('[data-action="toggle-agent-webhook"]').forEach((toggle) => {
    setChecked(toggle, context.agentWebhookEnabled);
    toggle.disabled = !context.agentMonitorEnabled;
  });
  syncClawdPage(context);
}

// The Clawd page's options are animated GIFs, so they exist only while the page
// shows; a hidden page would otherwise keep animating them.
function syncClawdPage(context: ViewSyncContext) {
  const tab = context.clawdTab;
  context.app.querySelectorAll<HTMLButtonElement>('[data-action="clawd-tab"]').forEach((button) => {
    setAttr(button, "aria-selected", button.dataset.mood === tab ? "true" : "false");
  });

  const grid = context.app.querySelector<HTMLElement>(".clawd-grid");
  if (!grid) {
    return;
  }
  const visible = context.mode === "settings" && context.settingsPage === "clawd";
  const ratio = window.devicePixelRatio || 1;
  const key = visible ? `${tab}|${context.clawdWork[tab]}|${ratio}` : "";
  if (grid.dataset.renderKey === key) {
    return;
  }
  grid.dataset.renderKey = key;
  if (!visible) {
    grid.replaceChildren();
    return;
  }

  grid.replaceChildren(
    ...clawdClipsFor(tab).map((clip) => {
      const size = clawdSize(clip, ratio);
      const option = createElement("button", {
        className: "clawd-option",
        attributes: { type: "button", role: "radio", "aria-checked": clip.id === context.clawdWork[tab] ? "true" : "false", title: clip.label },
        dataset: { action: "set-clawd", clip: clip.id }
      });
      const art = createElement("span", { className: "clawd-option-art" });
      const image = document.createElement("img");
      image.src = clip.src;
      image.alt = "";
      image.draggable = false;
      image.style.width = `${size.width}px`;
      image.style.height = `${size.height}px`;
      art.append(image);
      option.append(art, createElement("small", { text: clip.label }));
      return option;
    })
  );
}
