// Decides when the merged media snapshot is recomputed. There is no fixed
// interval: callers request an update when a source changed (requestPoll): the
// system media session, a bridge snapshot, NetEase's process state or cache
// files. Two timers remain, both only while they matter: one re-checks when the
// bridge snapshot would expire (the plugin stopped sending), and
// `setRefreshWhile` lets NetEase's time-based cache windows age out while
// cloudmusic.exe runs.
//
// Updates never overlap: a request during a running update runs one more update
// right after it.
import type { NormalizedMediaSnapshot } from "./media-normalizer";
import type { MediaRuntime } from "./media-runtime";

interface Startable {
  start(): unknown;
  stop(): void;
}

export interface MediaPollingOrchestratorOptions {
  runtime: Pick<MediaRuntime, "state">;
  inflinkBridge: Startable & { getLastSnapshotAt?(): number };
  nativeMediaSession: Startable;
  queryMediaSnapshot: () => Promise<NormalizedMediaSnapshot>;
  sendMediaSnapshot: (snapshot: NormalizedMediaSnapshot) => void;
  bridgeSnapshotMaxAgeMs?: number;
  now?: () => number;
}

function createMediaPollingOrchestrator(options: MediaPollingOrchestratorOptions) {
  const runtime = options.runtime;
  const inflinkBridge = options.inflinkBridge;
  const nativeMediaSession = options.nativeMediaSession;
  const queryMediaSnapshot = options.queryMediaSnapshot;
  const sendMediaSnapshot = options.sendMediaSnapshot;
  const bridgeSnapshotMaxAgeMs = Number(options.bridgeSnapshotMaxAgeMs) || 8000;
  const now = options.now ?? Date.now;

  if (!runtime || !inflinkBridge || !nativeMediaSession) {
    throw new Error("runtime, inflink bridge, and native media session are required to create media polling orchestrator.");
  }
  if (typeof queryMediaSnapshot !== "function" || typeof sendMediaSnapshot !== "function") {
    throw new Error("queryMediaSnapshot and sendMediaSnapshot are required to create media polling orchestrator.");
  }

  let started = false;
  let rerunRequested = false;
  let requestTimer: NodeJS.Timeout | undefined;
  let bridgeExpiryTimer: NodeJS.Timeout | undefined;
  let refreshTimer: NodeJS.Timeout | undefined;
  const soonTimers = new Set<NodeJS.Timeout>();

  function armBridgeExpiry() {
    if (!started) {
      return;
    }

    // Re-check just after the newest HTTP snapshot would expire. A snapshot read
    // from snapshot.json (HTTP down) has no such time here; it is at most as
    // old as now, so a full max age from now is late enough.
    const lastSnapshotAt = Number(inflinkBridge.getLastSnapshotAt?.()) || 0;
    let expiresAt = lastSnapshotAt + bridgeSnapshotMaxAgeMs + 100;
    if (expiresAt <= now()) {
      expiresAt = now() + bridgeSnapshotMaxAgeMs + 100;
    }
    const delay = expiresAt - now();
    if (bridgeExpiryTimer) {
      clearTimeout(bridgeExpiryTimer);
    }
    bridgeExpiryTimer = setTimeout(() => {
      bridgeExpiryTimer = undefined;
      void poll();
    }, delay);
  }

  async function poll(): Promise<void> {
    if (runtime.state.pollInFlight) {
      rerunRequested = true;
      return;
    }

    runtime.state.pollInFlight = true;

    try {
      const snapshot = await queryMediaSnapshot();
      sendMediaSnapshot(snapshot);
      if (snapshot?.active && snapshot.source === "inflink-bridge") {
        armBridgeExpiry();
      }
    } finally {
      runtime.state.pollInFlight = false;
      if (rerunRequested) {
        rerunRequested = false;
        void poll();
      }
    }
  }

  // Coalesces bursts of change notifications into one update.
  function requestPoll() {
    if (!started || requestTimer) {
      return;
    }

    requestTimer = setTimeout(() => {
      requestTimer = undefined;
      void poll();
    }, 0);
  }

  function setRefreshWhile(active: boolean, intervalMs = 5000) {
    if (active && started && !refreshTimer) {
      refreshTimer = setInterval(() => {
        void poll();
      }, intervalMs);
    } else if (!active && refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = undefined;
    }
  }

  function start() {
    if (started) {
      return;
    }

    started = true;
    const bridgeStarted = inflinkBridge.start();
    nativeMediaSession.start();
    void poll();
    return bridgeStarted;
  }

  function stop() {
    started = false;
    for (const timer of [requestTimer, bridgeExpiryTimer]) {
      if (timer) {
        clearTimeout(timer);
      }
    }
    requestTimer = undefined;
    bridgeExpiryTimer = undefined;
    setRefreshWhile(false);
    soonTimers.forEach((timer) => clearTimeout(timer));
    soonTimers.clear();

    inflinkBridge.stop();
    nativeMediaSession.stop();
  }

  // After a control command: some players only reflect it a moment later.
  function pollSoon(delay = 650) {
    const timer = setTimeout(() => {
      soonTimers.delete(timer);
      void poll();
    }, delay);
    soonTimers.add(timer);
  }

  return {
    poll,
    pollSoon,
    requestPoll,
    setRefreshWhile,
    start,
    stop
  };
}

export {
  createMediaPollingOrchestrator
};
