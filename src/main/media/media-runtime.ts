import type { LogStartup } from "../logger";
import type { NormalizedMediaSnapshot } from "./media-normalizer";

interface MediaRuntimeOptions {
  logStartup?: LogStartup;
  emitSnapshot?: (snapshot: NormalizedMediaSnapshot) => void;
}

interface MediaRuntimeState {
  pollInFlight: boolean;
  lastPayload: string;
  lastLogKey: string;
  lastActiveSnapshot: NormalizedMediaSnapshot | undefined;
}

function createMediaRuntime(options: MediaRuntimeOptions = {}) {
  const logStartup = options.logStartup ?? (() => {});
  const emitSnapshot = options.emitSnapshot ?? (() => {});
  const state: MediaRuntimeState = {
    pollInFlight: false,
    lastPayload: "",
    lastLogKey: "",
    lastActiveSnapshot: undefined
  };

  function sendMediaSnapshot(snapshot: NormalizedMediaSnapshot) {
    if (snapshot?.active) {
      state.lastActiveSnapshot = snapshot;
    }

    const payload = JSON.stringify({ ...snapshot, updatedAt: 0 });
    if (payload === state.lastPayload) {
      return;
    }

    state.lastPayload = payload;

    const logKey = [
      snapshot.active,
      snapshot.source,
      snapshot.sourceApp,
      snapshot.title,
      snapshot.artist,
      snapshot.status,
      snapshot.playing,
      snapshot.durationSeconds
    ].join("|");

    if (logKey !== state.lastLogKey) {
      state.lastLogKey = logKey;
      logStartup("media-update", {
        source: snapshot.source,
        sourceApp: snapshot.sourceApp,
        title: snapshot.title,
        artist: snapshot.artist,
        active: snapshot.active,
        hasCover: Boolean(snapshot.cover),
        ncmId: snapshot.ncmId || "",
        durationSeconds: snapshot.durationSeconds
      });
    }

    emitSnapshot(snapshot);
  }

  function getLastActiveSnapshot() {
    return state.lastActiveSnapshot;
  }

  function setLastActiveSnapshot(snapshot: NormalizedMediaSnapshot | undefined) {
    state.lastActiveSnapshot = snapshot;
  }

  return {
    state,
    getLastActiveSnapshot,
    sendMediaSnapshot,
    setLastActiveSnapshot
  };
}

export type MediaRuntime = ReturnType<typeof createMediaRuntime>;

export {
  createMediaRuntime
};
