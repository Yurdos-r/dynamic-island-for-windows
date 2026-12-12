import fs from "node:fs";
import { getSidecarPath } from "../app-paths";
import { createMediaController } from "../media";
import { createClipboardMonitor } from "../clipboard";
import { createPrivacyMonitor } from "../privacy";
import { createSystemMonitor } from "../system-monitor";
import { createArgusSource } from "../argus";
import { createKeyboardLockMonitor } from "../keyboard-lock";
import { createAgentMonitor, type AgentMonitorConfig } from "../agents";
import { createSidecar } from "../native/sidecar";
import {
  createSidecarClipboardListener,
  createSidecarMediaSession,
  createSidecarSystemProbe,
  createSidecarTaskbarWatch,
  createSidecarTopicSource
} from "../native/sidecar-sources";
import type {
  AgentsSnapshot,
  ClipboardSnapshot,
  KeyboardLockSnapshot,
  PrivacySnapshot,
  SystemSnapshot,
  UiSettings
} from "../../shared/contracts";
import type { LogStartup } from "../logger";
import type { Sidecar } from "../native/sidecar";
import type { TaskbarSnapshot } from "../native/sidecar-sources";
import type { NormalizedMediaSnapshot } from "../media/media-normalizer";
import type { MediaRouterAction } from "../media/media-control-router";

interface ProviderOrchestratorOptions {
  logStartup?: LogStartup;
  // undefined: start island-helper if it exists; null: run without it (tests).
  sidecar?: Sidecar | null;
  emitMediaSnapshot?: (snapshot: NormalizedMediaSnapshot) => void;
  emitClipboardSnapshot?: (snapshot: ClipboardSnapshot) => void;
  emitPrivacySnapshot?: (snapshot: PrivacySnapshot) => void;
  emitSystemSnapshot?: (snapshot: SystemSnapshot) => void;
  emitTaskbarSnapshot?: (snapshot: TaskbarSnapshot) => void;
  emitKeyboardLockSnapshot?: (snapshot: KeyboardLockSnapshot) => void;
  emitAgentsSnapshot?: (snapshot: AgentsSnapshot) => void;
}

type ProviderName = "media" | "clipboard" | "privacy" | "keyboardLock" | "system" | "taskbar" | "agents";

interface Provider {
  start(): unknown;
  stop(): void;
}

// One island-helper.exe serves every native data source. Without it (not
// Windows, or not built: `npm run build:native`) the app still runs, with the
// clipboard polled through Electron and no system media, privacy, taskbar,
// GPU/disk or lock-key data.
function createNativeSidecar(logStartup: LogStartup) {
  if (process.platform !== "win32") {
    return undefined;
  }

  const exePath = getSidecarPath();
  if (!fs.existsSync(exePath)) {
    logStartup("native-helper-missing", { exePath });
    return undefined;
  }

  logStartup("native-helper", { exePath });
  return createSidecar({ exePath, logStartup });
}

// Used when island-helper is not available: the taskbar counts as visible.
function createUnavailableTaskbarWatch() {
  const snapshot: TaskbarSnapshot = { available: false, visible: true, nativeReady: false };
  return {
    start: () => false,
    stop() {},
    getSnapshot: () => snapshot
  };
}

function createIslandProviderOrchestrator(options: ProviderOrchestratorOptions = {}) {
  const logStartup = options.logStartup || (() => {});
  const sidecar = options.sidecar === undefined ? createNativeSidecar(logStartup) : options.sidecar || undefined;
  const emitMediaSnapshot = options.emitMediaSnapshot || (() => {});
  const emitClipboardSnapshot = options.emitClipboardSnapshot || (() => {});
  const emitPrivacySnapshot = options.emitPrivacySnapshot || (() => {});
  const emitSystemSnapshot = options.emitSystemSnapshot || (() => {});
  const emitTaskbarSnapshot = options.emitTaskbarSnapshot || (() => {});
  const emitKeyboardLockSnapshot = options.emitKeyboardLockSnapshot || (() => {});
  const emitAgentsSnapshot = options.emitAgentsSnapshot || (() => {});

  const mediaController = createMediaController({
    logStartup,
    emitSnapshot: emitMediaSnapshot,
    ...(sidecar && {
      nativeMediaSession: createSidecarMediaSession({ sidecar, logStartup }),
      processSource: createSidecarTopicSource(sidecar, "process")
    })
  });
  const clipboardMonitor = createClipboardMonitor({
    logStartup,
    emitSnapshot: emitClipboardSnapshot,
    ...(sidecar && {
      createNativeClipboardListener: (listenerOptions) => createSidecarClipboardListener({ ...listenerOptions, sidecar })
    })
  });
  const privacyMonitor = createPrivacyMonitor({
    logStartup,
    emitSnapshot: emitPrivacySnapshot,
    ...(sidecar && { source: createSidecarTopicSource(sidecar, "privacy") })
  });
  const keyboardLockMonitor = createKeyboardLockMonitor({
    logStartup,
    emitSnapshot: emitKeyboardLockSnapshot,
    ...(sidecar && { source: createSidecarTopicSource(sidecar, "keyboard") })
  });
  const systemMonitor = createSystemMonitor({
    logStartup,
    emitSnapshot: emitSystemSnapshot,
    ...(sidecar && { probe: createSidecarSystemProbe({ sidecar }) }),
    argus: createArgusSource({ logStartup })
  });
  const agentMonitor = createAgentMonitor({
    logStartup,
    emitSnapshot: emitAgentsSnapshot,
    ...(sidecar && {
      source: createSidecarTopicSource(sidecar, "agents"),
      configure: (payload) => sidecar.request("agents.configure", payload)
    })
  });
  let agentConfig: AgentMonitorConfig = { webhookEnabled: false };
  const taskbarWatch = sidecar
    ? createSidecarTaskbarWatch({ sidecar, onUpdate: emitTaskbarSnapshot })
    : createUnavailableTaskbarWatch();

  // Every provider has start() and stop(); each runs only while something
  // shows its data. Media, clipboard and privacy run once the island renderer is
  // ready; lock-key hints and the system monitor follow their settings; the
  // taskbar watch runs for the window layout.
  const providerTable: Record<ProviderName, Provider> = {
    media: mediaController,
    clipboard: clipboardMonitor,
    privacy: privacyMonitor,
    keyboardLock: keyboardLockMonitor,
    system: systemMonitor,
    taskbar: taskbarWatch,
    agents: { start: () => agentMonitor.start(agentConfig), stop: () => agentMonitor.stop() }
  };
  const running = new Set<ProviderName>();

  function setProviderRunning(name: ProviderName, enabled: boolean) {
    const provider = providerTable[name];
    if (!provider || enabled === running.has(name)) {
      return;
    }

    if (enabled) {
      running.add(name);
      provider.start();
    } else {
      running.delete(name);
      provider.stop();
    }
  }

  function startMainProviders(settings: Partial<UiSettings> = {}) {
    setProviderRunning("media", true);
    setProviderRunning("clipboard", true);
    setProviderRunning("privacy", true);
    setProviderRunning("keyboardLock", settings.keyboardLockHintsEnabled !== false);
    syncAgentMonitor(settings);
  }

  // The agents topic only runs while the monitor is on; the webhook listens only
  // while both are on.
  function syncAgentMonitor(settings: Partial<UiSettings> = {}) {
    agentConfig = { webhookEnabled: settings.agentWebhookEnabled === true };
    agentMonitor.reconfigure(agentConfig);
    setProviderRunning("agents", settings.agentMonitorEnabled !== false);
  }

  // Argus is only consulted while the user turned it on in settings; it is
  // spawned only while the system monitor runs.
  function syncSystemSource(settings: Partial<UiSettings> = {}) {
    systemMonitor.setArgusEnabled(settings.systemArgusEnabled === true);
  }

  function stopAll() {
    for (const name of [...running]) {
      setProviderRunning(name, false);
    }
    sidecar?.stop();
  }

  return {
    acceptClipboardPending: (id: string) => clipboardMonitor.acceptPending(id),
    clearClipboardItems: () => clipboardMonitor.clearItems(),
    controlMedia: (action: MediaRouterAction) => mediaController.control(action),
    dismissClipboardPending: (id: string) => clipboardMonitor.dismissPending(id),
    removeClipboardItem: (id: string) => clipboardMonitor.removeItem(id),
    seekMedia: (seconds: number) => mediaController.control("seek", seconds),
    startMainProviders,
    startTaskbarWatch: () => setProviderRunning("taskbar", true),
    stopAll,
    syncAgentMonitor,
    syncSystemSource,
    syncKeyboardLockHintsRunning: (enabled: boolean) => setProviderRunning("keyboardLock", enabled),
    syncSystemMonitorRunning: (enabled: boolean) => setProviderRunning("system", enabled),
    writeClipboardText: (text: string) => clipboardMonitor.writeText(text)
  };
}

export type IslandProviderOrchestrator = ReturnType<typeof createIslandProviderOrchestrator>;

export {
  createIslandProviderOrchestrator,
  createNativeSidecar
};
