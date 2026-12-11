import { afterEach, describe, expect, it, vi } from "vitest";
import { advancePlaybackClock, createPlaybackTicker } from "../src/renderer/app/playback-ticker";

const clamp = (seconds: number) => Math.max(0, Math.min(seconds, 200));

describe("playback ticker", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("ticks only while active", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
    const onTick = vi.fn();
    const ticker = createPlaybackTicker(onTick, 250);

    ticker.update(false);
    vi.advanceTimersByTime(1000);
    expect(onTick).not.toHaveBeenCalled();

    ticker.update(true);
    ticker.update(true);
    vi.advanceTimersByTime(1000);
    expect(onTick).toHaveBeenCalledTimes(4);

    ticker.update(false);
    vi.advanceTimersByTime(1000);
    expect(onTick).toHaveBeenCalledTimes(4);
    expect(ticker.isRunning()).toBe(false);
  });
});

describe("playback clock", () => {
  it("adds the whole time since the anchor while playing, even with nothing drawn in between", () => {
    const state = { progressSeconds: 10, lastPlaybackSyncTime: 1000, draggingProgress: false };

    advancePlaybackClock(state, true, 1000 + 95_000, clamp);

    expect(state.progressSeconds).toBe(105);
    expect(state.lastPlaybackSyncTime).toBe(96_000);
  });

  it("only moves the anchor while paused or dragging", () => {
    const paused = { progressSeconds: 10, lastPlaybackSyncTime: 0, draggingProgress: false };
    advancePlaybackClock(paused, false, 5000, clamp);
    expect(paused).toEqual({ progressSeconds: 10, lastPlaybackSyncTime: 5000, draggingProgress: false });

    const dragging = { progressSeconds: 10, lastPlaybackSyncTime: 0, draggingProgress: true };
    advancePlaybackClock(dragging, true, 5000, clamp);
    expect(dragging.progressSeconds).toBe(10);
    expect(dragging.lastPlaybackSyncTime).toBe(5000);
  });

  it("clamps to the track and ignores a clock that went backwards", () => {
    const state = { progressSeconds: 190, lastPlaybackSyncTime: 0, draggingProgress: false };
    advancePlaybackClock(state, true, 60_000, clamp);
    expect(state.progressSeconds).toBe(200);

    advancePlaybackClock(state, true, 50_000, clamp);
    expect(state.progressSeconds).toBe(200);
  });
});
