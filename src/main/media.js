const { runPowerShellJson: defaultRunPowerShellJson, runTextCommand: defaultRunTextCommand } = require("./commands");
const { createInflinkBridge } = require("./inflink-bridge");
const { createNativeMediaSession } = require("./native-media");
const { createNeteaseProvider } = require("./netease");
const { normalizeMediaSnapshot } = require("./media/media-normalizer");
const { createMediaControlRouter } = require("./media/media-control-router");
const { createMediaPollingOrchestrator } = require("./media/media-polling-orchestrator");
const { createMediaRuntime } = require("./media/media-runtime");
const { createMediaSourceQuery } = require("./media/media-source-query");
const { createFileChangeWatcher } = require("./media/file-change-watcher");
const { FILE_SNAPSHOT_NAME, SNAPSHOT_MAX_AGE_MS } = require("./inflink/bridge-contract");
const { MEDIA_CONTROL_ACTION_SET } = require("../shared/island-contracts");

// Legacy (PowerShell helper) mode only; with island-helper the snapshot is
// recomputed when a source changes.
const MEDIA_POLL_INTERVAL = 300;
// While cloudmusic.exe runs, NetEase's cache entries age out on a clock, not on
// a file write, so the snapshot is also refreshed this often.
const NETEASE_REFRESH_INTERVAL_MS = 5000;
const MEDIA_CONTROL_ACTIONS = MEDIA_CONTROL_ACTION_SET;

function createMediaController(options = {}) {
  const logStartup = typeof options.logStartup === "function" ? options.logStartup : () => {};
  const emitSnapshot = typeof options.emitSnapshot === "function" ? options.emitSnapshot : () => {};
  const runPowerShellJson = options.runPowerShellJson || defaultRunPowerShellJson;
  const runTextCommand = options.runTextCommand || defaultRunTextCommand;
  const platform = options.platform || process.platform;
  const neteaseProvider = createNeteaseProvider({
    logStartup,
    runTextCommand,
    processStatePushed: Boolean(options.processSource)
  });
  // island-helper supplies the media session and the cloudmusic.exe process
  // state when it is available; otherwise the PowerShell helper and tasklist.
  const nativeMediaSession =
    options.nativeMediaSession ||
    createNativeMediaSession({
      logStartup,
      platform,
      pollInterval: MEDIA_POLL_INTERVAL
    });
  const processSource = options.processSource;
  const usesHelper = Boolean(options.nativeMediaSession);
  const eventDriven = usesHelper && typeof nativeMediaSession.onChange === "function";
  const runtime = createMediaRuntime({ logStartup, emitSnapshot });
  const inflinkBridge = createInflinkBridge({
    logStartup,
    onSnapshot: (snapshot) => {
      if (eventDriven) {
        // Merge with the other sources: an inactive bridge snapshot must not
        // hide another player that is still playing.
        polling.requestPoll();
        return;
      }
      sendMediaSnapshot(normalizeMediaSnapshot(snapshot));
    }
  });
  const sourceQuery = createMediaSourceQuery({
    platform,
    logStartup,
    runPowerShellJson,
    nativeMediaSession,
    inflinkBridge,
    neteaseProvider,
    runtime,
    powerShellFallback: !usesHelper
  });
  const polling = createMediaPollingOrchestrator({
    runtime,
    inflinkBridge,
    nativeMediaSession,
    queryMediaSnapshot: sourceQuery.queryMediaSnapshot,
    sendMediaSnapshot,
    pollInterval: MEDIA_POLL_INTERVAL,
    eventDriven,
    bridgeSnapshotMaxAgeMs: SNAPSHOT_MAX_AGE_MS
  });
  const neteaseCacheWatcher = createFileChangeWatcher({
    targets: neteaseProvider.getCacheWatchTargets(),
    onChange: () => polling.requestPoll(),
    logStartup,
    label: "netease-cache-watch"
  });
  // snapshot.json is the plugin's fallback when HTTP fails.
  const bridgeFileWatcher = createFileChangeWatcher({
    targets: inflinkBridge.getFileBridgeDirs().map((dir) => ({ dir, names: [FILE_SNAPSHOT_NAME] })),
    onChange: () => polling.requestPoll(),
    logStartup,
    label: "bridge-file-watch",
    delayMs: 150
  });
  let started = false;
  let neteaseRunning = false;
  const controlRouter = createMediaControlRouter({
    platform,
    logStartup,
    runPowerShellJson,
    nativeMediaSession,
    inflinkBridge,
    neteaseProvider,
    runtime,
    pollSoon: polling.pollSoon,
    powerShellFallback: !options.nativeMediaSession,
    sendMediaKey: typeof nativeMediaSession.sendMediaKey === "function" ? nativeMediaSession.sendMediaKey : undefined
  });

  function sendMediaSnapshot(snapshot) {
    runtime.sendMediaSnapshot(snapshot);
  }

  async function poll() {
    return polling.poll();
  }

  function setNeteaseRunning(running) {
    if (running === neteaseRunning) {
      return;
    }

    neteaseRunning = running;
    logStartup("netease-process", { running });
    if (!eventDriven) {
      return;
    }

    if (running) {
      neteaseCacheWatcher.start();
    } else {
      neteaseCacheWatcher.stop();
    }
    polling.setRefreshWhile(running, NETEASE_REFRESH_INTERVAL_MS);
    polling.requestPoll();
  }

  function start() {
    if (started) {
      return;
    }

    started = true;
    if (eventDriven) {
      nativeMediaSession.onChange(() => polling.requestPoll());
    }
    const bridgeStarted = polling.start();
    if (eventDriven) {
      // The bridge creates its directories while starting.
      void Promise.resolve(bridgeStarted)
        .catch(() => {})
        .then(() => {
          if (started) {
            bridgeFileWatcher.start();
          }
        });
    }
    processSource?.start(
      (value) => {
        neteaseProvider.setProcessState(value);
        setNeteaseRunning(value?.cloudmusic === true);
      },
      () => {
        neteaseProvider.clearProcessState();
        setNeteaseRunning(false);
      }
    );
  }

  function stop() {
    started = false;
    if (eventDriven) {
      nativeMediaSession.onChange(undefined);
    }
    polling.stop();
    processSource?.stop();
    neteaseProvider.clearProcessState();
    setNeteaseRunning(false);
    neteaseCacheWatcher.stop();
    bridgeFileWatcher.stop();
  }

  async function control(action, positionSeconds) {
    return controlRouter.control(action, positionSeconds);
  }

  return {
    start,
    stop,
    poll,
    control
  };
}

module.exports = {
  MEDIA_CONTROL_ACTIONS,
  createMediaController,
  normalizeMediaSnapshot
};
