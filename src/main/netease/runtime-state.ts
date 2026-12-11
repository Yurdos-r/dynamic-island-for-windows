import type { NeteaseTrack } from "./track-metadata";

interface PlaybackState {
  trackKey: string;
  positionSeconds: number;
  playing: boolean;
  updatedAt: number;
}

function getTrackKey(track: Partial<NeteaseTrack> | undefined) {
  return [track?.id, track?.title, track?.artist, track?.durationSeconds].filter(Boolean).join("|");
}

function createNeteaseRuntimeState() {
  let playbackState: PlaybackState | undefined;
  let lastSnapshotLogKey = "";

  function getEstimatedPosition(track: NeteaseTrack) {
    const now = Date.now();
    const trackKey = getTrackKey(track);
    const durationSeconds = Math.max(1, Math.round(track.durationSeconds || 1));
    const previous = playbackState;

    if (!previous || previous.trackKey !== trackKey) {
      const startedPositionSeconds = track.startedAtMs !== undefined && Number.isFinite(track.startedAtMs)
        ? Math.max(0, Math.min(durationSeconds, (now - track.startedAtMs) / 1000))
        : 0;

      playbackState = {
        trackKey,
        positionSeconds: startedPositionSeconds,
        playing: true,
        updatedAt: now
      };

      return { positionSeconds: Math.round(startedPositionSeconds), playing: true };
    }

    const elapsedSeconds = previous.playing ? Math.max(0, (now - previous.updatedAt) / 1000) : 0;
    const positionSeconds = Math.min(durationSeconds, previous.positionSeconds + elapsedSeconds);

    playbackState = {
      ...previous,
      positionSeconds,
      updatedAt: now
    };

    return {
      positionSeconds: Math.round(positionSeconds),
      playing: previous.playing
    };
  }

  function nudgePlaybackAfterControl(action: string) {
    if (!playbackState) {
      return;
    }

    if (action === "toggle-play") {
      playbackState = {
        ...playbackState,
        playing: !playbackState.playing,
        updatedAt: Date.now()
      };
      return;
    }

    if (action === "previous-track" || action === "next-track") {
      playbackState = {
        ...playbackState,
        positionSeconds: 0,
        playing: true,
        updatedAt: Date.now()
      };
    }
  }

  function setPlaybackPosition(positionSeconds: number) {
    if (!playbackState) {
      return false;
    }

    playbackState = {
      ...playbackState,
      positionSeconds: Math.max(0, Number(positionSeconds) || 0),
      updatedAt: Date.now()
    };

    return true;
  }

  function shouldLogSnapshot(logKey: string) {
    if (logKey === lastSnapshotLogKey) {
      return false;
    }

    lastSnapshotLogKey = logKey;
    return true;
  }

  return {
    getEstimatedPosition,
    nudgePlaybackAfterControl,
    setPlaybackPosition,
    shouldLogSnapshot
  };
}

export type NeteaseRuntimeState = ReturnType<typeof createNeteaseRuntimeState>;

export {
  createNeteaseRuntimeState,
  getTrackKey
};
