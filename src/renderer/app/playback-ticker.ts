// Advances the progress bar between media snapshots. It used to run every
// 250 ms for the lifetime of the page; now it only runs while media is playing.
export function createPlaybackTicker(onTick: () => void, onStart: () => void, intervalMs = 250) {
  let timer: number | undefined;

  return {
    update(active: boolean) {
      if (active && timer === undefined) {
        // Measure elapsed time from now, not from when playback last paused.
        onStart();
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
