import type { LogStartup } from "../logger";
import type { NeteaseRuntimeState } from "./runtime-state";
import type { NeteaseTrack, NeteaseTrackCandidate } from "./track-metadata";

function createSnapshotFromTrack(track: NeteaseTrack, source: string, positionSeconds = 0, playing = true) {
  return {
    available: true,
    active: true,
    playing,
    status: playing ? "Playing" : "Paused",
    title: track.title,
    artist: track.artist,
    albumTitle: track.albumTitle,
    cover: track.cover,
    sourceApp: "cloudmusic.exe",
    source,
    controllable: true,
    durationSeconds: track.durationSeconds,
    positionSeconds,
    updatedAt: Date.now()
  };
}

function createNeteaseSnapshotFactory(options: { logStartup?: LogStartup; runtime: Pick<NeteaseRuntimeState, "shouldLogSnapshot"> }) {
  const logStartup = options.logStartup ?? (() => {});
  const runtime = options.runtime;

  function logSnapshotIfChanged(candidate: NeteaseTrackCandidate) {
    const logKey = [candidate.source, candidate.track.id, candidate.track.title, candidate.track.artist].join("|");
    if (!runtime.shouldLogSnapshot(logKey)) {
      return;
    }

    logStartup("netease-snapshot", {
      source: candidate.source,
      title: candidate.track.title,
      artist: candidate.track.artist
    });
  }

  function logInflinkIdMatch(ncmId: string, candidate: NeteaseTrackCandidate) {
    logStartup("netease-inflink-id-match", {
      ncmId,
      source: candidate.source,
      title: candidate.track.title,
      artist: candidate.track.artist
    });
  }

  return {
    createSnapshotFromTrack,
    logInflinkIdMatch,
    logSnapshotIfChanged
  };
}

export type NeteaseSnapshot = ReturnType<typeof createSnapshotFromTrack>;
export type NeteaseSnapshotFactory = ReturnType<typeof createNeteaseSnapshotFactory>;

export {
  createNeteaseSnapshotFactory,
  createSnapshotFromTrack
};
