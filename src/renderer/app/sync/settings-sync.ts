import { setAttr } from "../dom";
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
}
