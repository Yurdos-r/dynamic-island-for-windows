import path from "node:path";
import { runTextCommand as defaultRunTextCommand } from "./commands";
import { createNeteaseHistoryReader } from "./netease/cache-reader";
import {
  isCloudMusicMediaSnapshot,
  isNeteaseSnapshot
} from "./netease/track-metadata";
import { createNeteaseRuntimeState } from "./netease/runtime-state";
import { createNeteaseSnapshotFactory } from "./netease/snapshot-factory";
import { createNeteaseProcessRuntime } from "./netease/process-webcmd";
import { createNeteaseTrackSelector } from "./netease/track-selector";
import type { RunTextCommand } from "./commands";
import type { LogStartup } from "./logger";
import type { SqliteDatabaseConstructor } from "./netease/cache-reader";
import type { NeteaseSnapshot } from "./netease/snapshot-factory";
import type { NormalizedMediaSnapshot } from "./media/media-normalizer";
import type { WatchTarget } from "./media/file-change-watcher";

// node:sqlite is loaded lazily so a runtime without it still starts.
let SqliteDatabaseSync: SqliteDatabaseConstructor | undefined;
try {
  ({ DatabaseSync: SqliteDatabaseSync } = require("node:sqlite") as { DatabaseSync: SqliteDatabaseConstructor });
} catch {
  SqliteDatabaseSync = undefined;
}

interface NeteaseProviderOptions {
  logStartup?: LogStartup;
  runTextCommand?: RunTextCommand;
  env?: NodeJS.ProcessEnv;
  sqliteDatabaseSync?: SqliteDatabaseConstructor;
}

type InactiveNeteaseSnapshot = { available: boolean; active: false; sourceApp?: string };

function createNeteaseProvider(options: NeteaseProviderOptions = {}) {
  const logStartup = options.logStartup ?? (() => {});
  const runTextCommand = options.runTextCommand || defaultRunTextCommand;
  const env = options.env || process.env;
  const sqliteDatabaseSync = options.sqliteDatabaseSync || SqliteDatabaseSync;
  const historyReader = createNeteaseHistoryReader({ sqliteDatabaseSync, logStartup });
  const runtime = createNeteaseRuntimeState();
  const snapshotFactory = createNeteaseSnapshotFactory({ runtime, logStartup });
  const processRuntime = createNeteaseProcessRuntime({ env, logStartup, runTextCommand });
  const trackSelector = createNeteaseTrackSelector({ env, historyReader });

  async function getSnapshot(): Promise<NeteaseSnapshot | InactiveNeteaseSnapshot> {
    if (!(await processRuntime.isRunning())) {
      return { available: false, active: false };
    }

    const best = trackSelector.pickSnapshotCandidate();
    if (!best) {
      return { available: true, active: false, sourceApp: "cloudmusic.exe" };
    }

    const playback = runtime.getEstimatedPosition(best.track);
    snapshotFactory.logSnapshotIfChanged(best);

    return snapshotFactory.createSnapshotFromTrack(best.track, best.source, playback.positionSeconds, playback.playing);
  }

  async function enrichMediaSnapshot(mediaSnapshot: NormalizedMediaSnapshot): Promise<NeteaseSnapshot | undefined> {
    const fromCloudMusic = isCloudMusicMediaSnapshot(mediaSnapshot);
    if (fromCloudMusic) {
      // The media session already proves the process is running.
      processRuntime.noteRunning(true);
    } else if (!(await processRuntime.isRunning())) {
      return undefined;
    }

    const idMatch = trackSelector.pickIdEnrichmentCandidate(mediaSnapshot);
    if (idMatch) {
      snapshotFactory.logInflinkIdMatch(idMatch.ncmId, idMatch);

      return snapshotFactory.createSnapshotFromTrack(
        idMatch.track,
        idMatch.source,
        Math.max(0, Math.round(mediaSnapshot.positionSeconds || 0)),
        mediaSnapshot.playing === true
      );
    }

    const match = trackSelector.pickTextEnrichmentCandidate(mediaSnapshot);

    if (!match) {
      return undefined;
    }

    return snapshotFactory.createSnapshotFromTrack(
      match.track,
      match.source,
      Math.max(0, Math.round(mediaSnapshot.positionSeconds || 0)),
      mediaSnapshot.playing === true
    );
  }

  // The directories and files NetEase writes while playing, for fs.watch.
  function getCacheWatchTargets(): WatchTarget[] {
    const { playingListPath, fmPlayPath, webDbPath } = trackSelector.getCachePaths();
    const webDbName = path.basename(webDbPath);
    return [
      { dir: path.dirname(playingListPath), names: [path.basename(playingListPath), path.basename(fmPlayPath)] },
      { dir: path.dirname(webDbPath), names: [webDbName, `${webDbName}-wal`] }
    ];
  }

  return {
    clearProcessState: processRuntime.clearProcessState,
    getCacheWatchTargets,
    isRunning: processRuntime.isRunning,
    noteRunning: processRuntime.noteRunning,
    setProcessState: processRuntime.setProcessState,
    getSnapshot,
    enrichMediaSnapshot,
    runWebCommand: processRuntime.runWebCommand,
    nudgePlaybackAfterControl: runtime.nudgePlaybackAfterControl,
    setPlaybackPosition: runtime.setPlaybackPosition
  };
}

export type NeteaseProvider = ReturnType<typeof createNeteaseProvider>;

export {
  createNeteaseProvider,
  isNeteaseSnapshot
};
