// Playback progress between media snapshots.
//
// The position is kept as an anchor (progressSeconds at lastPlaybackSyncTime)
// and advanced to "now" whenever the UI syncs, so it stays correct no matter
// how long nothing was drawn. The ticker only exists to redraw the progress
// bar, time, and lyrics while they are on screen: they live in the expanded
// card, and redrawing them while the island is collapsed made the renderer
// lay out ~70 frames a second during playback (the bar animates its width).

export interface PlaybackClockState {
  progressSeconds: number;
  lastPlaybackSyncTime: number;
  draggingProgress: boolean;
}

// Moves the anchor to `now`. While `wasPlaying`, the time since the previous
// anchor is added to the position (clamped by the caller's `clamp`).
export function advancePlaybackClock(
  state: PlaybackClockState,
  wasPlaying: boolean,
  now: number,
  clamp: (seconds: number) => number
) {
  if (wasPlaying && !state.draggingProgress) {
    const elapsedSeconds = (now - state.lastPlaybackSyncTime) / 1000;
    if (elapsedSeconds > 0) {
      state.progressSeconds = clamp(state.progressSeconds + elapsedSeconds);
    }
  }

  state.lastPlaybackSyncTime = now;
}

export function createPlaybackTicker(onTick: () => void, intervalMs = 250) {
  let timer: number | undefined;

  return {
    update(active: boolean) {
      if (active && timer === undefined) {
        timer = window.setInterval(onTick, intervalMs);
      } else if (!active && timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
      }
    },
    isRunning() {
      return timer !== undefined;
    }
  };
}
