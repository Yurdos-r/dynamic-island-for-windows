import { setDataset } from "../dom";
import type { ViewSyncContext } from "./view-sync-context";

export function syncAppShellDataset(context: ViewSyncContext, cardModes: IslandMode[], cardIndex: number) {
  // #app carries the data-* flags most selectors key on, so an unchanged write
  // would still invalidate style for the whole tree.
  setDataset(context.app, {
    mode: context.mode,
    glass: context.glassStyle,
    glassIntensity: context.glassIntensity,
    playing: context.playing ? "true" : "false",
    favorited: context.favorited ? "true" : "false",
    progressDragging: context.draggingProgress ? "true" : "false",
    mediaActive: context.systemMediaActive || context.mediaEntering || context.mediaExiting ? "true" : "false",
    mediaEntering: context.mediaEntering ? "true" : "false",
    mediaExiting: context.mediaExiting ? "true" : "false",
    capsuleAppearing: context.capsuleAppearing ? "true" : "false",
    capsuleDisappearing: context.capsuleDisappearing ? "true" : "false",
    privacyActive: context.privacyState.active ? "true" : "false",
    privacyKind: context.privacyState.kind,
    priorityTransition: context.priorityTransition,
    priorityStage: context.priorityTransitionStage,
    clipboardPrompt: context.clipboardPromptVisible ? "true" : "false",
    clipboardHasItems: context.hasClipboardItems() ? "true" : "false",
    cardCount: cardModes.length.toString(),
    cardIndex: cardIndex >= 0 ? cardIndex.toString() : "-1",
    settingsPage: context.settingsPage,
    layout: context.layout,
    systemMonitor: context.systemMonitorEnabled ? "true" : "false",
    keyboardLockHints: context.keyboardLockHintsEnabled ? "true" : "false",
    keyboardLockEnabled: context.keyboardLockHint?.enabled ? "true" : "false",
    startup: context.startupEnabled ? "true" : "false",
    idleSystem: context.isIdleSystemActive() ? "true" : "false",
    idleAgents: context.isIdleAgentsActive() ? "true" : "false",
    agentMonitor: context.agentMonitorEnabled ? "true" : "false",
    systemState: context.systemSnapshot.state
  });
}
