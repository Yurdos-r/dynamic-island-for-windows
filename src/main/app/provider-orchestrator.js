const fs = require("node:fs");
const { getSidecarPath } = require("../app-paths");
const { createMediaController } = require("../media");
const { createClipboardMonitor } = require("../clipboard");
const { createPrivacyMonitor } = require("../privacy");
const { createNativeTaskbarWatch } = require("../native-taskbar");
const { createSystemMonitor } = require("../system-monitor");
const { createKeyboardLockMonitor } = require("../keyboard-lock");
const { createSidecar } = require("../native/sidecar");
const {
  createSidecarClipboardListener,
  createSidecarMediaSession,
  createSidecarSystemProbe,
  createSidecarTaskbarWatch,
  createSidecarTopicSource
} = require("../native/sidecar-sources");

// One island-helper.exe serves every native data source. The PowerShell
// helpers remain as a fallback (ISLAND_LEGACY_HELPERS=1, or no helper exe)
// until they are removed.
function createNativeSidecar(logStartup, env = process.env) {
  if (process.platform !== "win32") {
    return undefined;
  }

  if (env.ISLAND_LEGACY_HELPERS === "1") {
    logStartup("native-helpers", { mode: "powershell", reason: "ISLAND_LEGACY_HELPERS" });
    return undefined;
  }

  const exePath = getSidecarPath();
  if (!fs.existsSync(exePath)) {
    logStartup("native-helpers", { mode: "powershell", reason: "island-helper-missing", exePath });
    return undefined;
  }

  logStartup("native-helpers", { mode: "island-helper", exePath });
  return createSidecar({ exePath, logStartup });
}

function createIslandProviderOrchestrator(options = {}) {
  const logStartup = options.logStartup || (() => {});
  const sidecar = options.sidecar === undefined ? createNativeSidecar(logStartup) : options.sidecar || undefined;
  const emitMediaSnapshot = options.emitMediaSnapshot || (() => {});
  const emitClipboardSnapshot = options.emitClipboardSnapshot || (() => {});
  const emitPrivacySnapshot = options.emitPrivacySnapshot || (() => {});
  const emitSystemSnapshot = options.emitSystemSnapshot || (() => {});
  const emitTaskbarSnapshot = options.emitTaskbarSnapshot || (() => {});
  const emitKeyboardLockSnapshot = options.emitKeyboardLockSnapshot || (() => {});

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
    ...(sidecar && { probe: createSidecarSystemProbe({ sidecar }) })
  });
  const taskbarWatch = sidecar
    ? createSidecarTaskbarWatch({ sidecar, onUpdate: emitTaskbarSnapshot })
    : createNativeTaskbarWatch({
        logStartup,
        pollInterval: options.taskbarPollInterval,
        onUpdate: emitTaskbarSnapshot
      });

  function startMainProviders() {
    mediaController.start();
    clipboardMonitor.start();
    privacyMonitor.start();
    keyboardLockMonitor.start();
  }

  function syncSystemMonitorRunning(enabled) {
    if (enabled) {
      systemMonitor.start();
    } else {
      systemMonitor.stop();
    }
  }

  function startTaskbarWatch() {
    taskbarWatch.start();
  }

  function stopAll() {
    mediaController.stop();
    clipboardMonitor.stop();
    privacyMonitor.stop();
    keyboardLockMonitor.stop();
    systemMonitor.stop();
    taskbarWatch.stop();
    sidecar?.stop();
  }

  return {
    acceptClipboardPending: (id) => clipboardMonitor.acceptPending(id),
    clearClipboardItems: () => clipboardMonitor.clearItems(),
    controlMedia: (action) => mediaController.control(action),
    dismissClipboardPending: (id) => clipboardMonitor.dismissPending(id),
    removeClipboardItem: (id) => clipboardMonitor.removeItem(id),
    seekMedia: (seconds) => mediaController.control("seek", seconds),
    startMainProviders,
    startTaskbarWatch,
    stopAll,
    syncSystemMonitorRunning,
    writeClipboardText: (text) => clipboardMonitor.writeText(text)
  };
}

module.exports = {
  createIslandProviderOrchestrator,
  createNativeSidecar
};
