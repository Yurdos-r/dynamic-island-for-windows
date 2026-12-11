const { runTextCommand: defaultRunTextCommand } = require("./commands");
const { createInflinkBridge } = require("./inflink-bridge");
const { createNeteaseProvider } = require("./netease");
const { normalizeMediaSnapshot } = require("./media/media-normalizer");
const { createMediaControlRouter } = require("./media/media-control-router");
const { createMediaPollingOrchestrator } = require("./media/media-polling-orchestrator");
const { createMediaRuntime } = require("./media/media-runtime");
const { createMediaSourceQuery } = require("./media/media-source-query");
const { createFileChangeWatcher } = require("./media/file-change-watcher");
const { FILE_SNAPSHOT_NAME, SNAPSHOT_MAX_AGE_MS } = require("./inflink/bridge-contract");
const { MEDIA_CONTROL_ACTION_SET } = require("../shared/island-contracts");

// While cloudmusic.exe runs, NetEase's cache entries age out on a clock, not on
// a file write, so the snapshot is also refreshed this often.
const NETEASE_REFRESH_INTERVAL_MS = 5000;
const MEDIA_CONTROL_ACTIONS = MEDIA_CONTROL_ACTION_SET;

// Stands in for island-helper's media session when the helper is not available
// (not Windows, or the exe is missing): no system media, the bridge still works.
function createUnavailableMediaSession() {
  const unavailable = (action) =>
    Promise.resolve({
      ok: false,
      available: false,
      active: false,
      action,
      transport: "native-gsmtc-helper",
      error: "island-helper is not available."
    });

  return {
    start: () => false,
    stop() {},
    onChange() {},
    getSnapshot: () => ({ available: false, active: false, nativeUnavailable: true, source: "windows-media-session" }),
    control: unavailable,
    sendMediaKey: unavailable,
    ready: false
  };
}

// Merges the system media session, the BetterNCM bridge and NetEase's cache
// into one snapshot. It is recomputed when one of them changes; see
// media/media-polling-orchestrator.js.
function createMediaController(options = {}) {
  const logStartup = typeof options.logStartup === "function" ? options.logStartup : () => {};
  const emitSnapshot = typeof options.emitSnapshot === "function" ? options.emitSnapshot : () => {};
  const runTextCommand = options.runTextCommand || defaultRunTextCommand;
  const platform = options.platform || process.platform;
  const neteaseProvider = createNeteaseProvider({ logStartup, runTextCommand });
  // island-helper's media topic and its cloudmusic.exe process state.
  const nativeMediaSession = options.nativeMediaSession || createUnavailableMediaSession();
  const processSource = options.processSource;
  const runtime = createMediaRuntime({ logStartup, emitSnapshot });
  const inflinkBridge = createInflinkBridge({
    logStartup,
    // Merge with the other sources: an inactive bridge snapshot must not hide
    // another player that is still playing.
    onSnapshot: () => polling.requestPoll()
  });
  const sourceQuery = createMediaSourceQuery({
    platform,
    nativeMediaSession,
    inflinkBridge,
    neteaseProvider,
    runtime
  });
  const polling = createMediaPollingOrchestrator({
    runtime,
    inflinkBridge,
    nativeMediaSession,
    queryMediaSnapshot: sourceQuery.queryMediaSnapshot,
    sendMediaSnapshot,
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
    nativeMediaSession,
    inflinkBridge,
    neteaseProvider,
    runtime,
    pollSoon: polling.pollSoon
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
    nativeMediaSession.onChange(() => polling.requestPoll());
    const bridgeStarted = polling.start();
    // The bridge creates its directories while starting.
    void Promise.resolve(bridgeStarted)
      .catch(() => {})
      .then(() => {
        if (started) {
          bridgeFileWatcher.start();
        }
      });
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
    nativeMediaSession.onChange(undefined);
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
