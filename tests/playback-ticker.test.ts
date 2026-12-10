import { afterEach, describe, expect, it, vi } from "vitest";
import { createPlaybackTicker } from "../src/renderer/app/playback-ticker";

describe("playback ticker", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("ticks only while active and resets the sync time when it starts", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
    const onTick = vi.fn();
    const onStart = vi.fn();
    const ticker = createPlaybackTicker(onTick, onStart, 250);

    ticker.update(false);
    vi.advanceTimersByTime(1000);
    expect(onTick).not.toHaveBeenCalled();

    ticker.update(true);
    ticker.update(true);
    expect(onStart).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(onTick).toHaveBeenCalledTimes(4);

    ticker.update(false);
    vi.advanceTimersByTime(1000);
    expect(onTick).toHaveBeenCalledTimes(4);
    expect(ticker.isRunning()).toBe(false);
  });
});
