const fs = require("node:fs");
const { getSidecarPath } = require("../app-paths");
const { createMediaController } = require("../media");
const { createClipboardMonitor } = require("../clipboard");
const { createPrivacyMonitor } = require("../privacy");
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

// One island-helper.exe serves every native data source. Without it (not
// Windows, or not built: `npm run build:native`) the app still runs, with the
// clipboard polled through Electron and no system media, privacy, taskbar,
// GPU/disk or lock-key data.
function createNativeSidecar(logStartup) {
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
  return {
    start: () => false,
    stop() {},
    getSnapshot: () => ({ available: false, visible: true, nativeReady: false })
  };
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
    : createUnavailableTaskbarWatch();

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
