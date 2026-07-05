import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { createBridgeRuntime } = require("../src/main/inflink/bridge-runtime");

function createSnapshot(overrides = {}) {
  return {
    active: true,
    title: "Song",
    artist: "Artist",
    playing: false,
    positionSeconds: 10,
    durationSeconds: 200,
    cover: "",
    ncmId: "123",
    bridgeStatus: "connected",
    lyrics: [],
    lyricsSource: "",
    ...overrides
  };
}

describe("bridge runtime", () => {
  it("pushes a new HTTP snapshot when lyrics arrive without media metadata changes", () => {
    const onSnapshot = vi.fn();
    const runtime = createBridgeRuntime({ onSnapshot });

    runtime.setLastSnapshot(createSnapshot(), "http");
    runtime.setLastSnapshot(createSnapshot({
      lyrics: [{ timeMs: 0, text: "first line" }],
      lyricsSource: "netease-lyric-api"
    }), "http");
    runtime.setLastSnapshot(createSnapshot({
      lyrics: [{ timeMs: 0, text: "first line" }],
      lyricsSource: "netease-lyric-api"
    }), "http");

    expect(onSnapshot).toHaveBeenCalledTimes(2);
    expect(onSnapshot.mock.calls[1][0].lyrics).toMatchObject([{ text: "first line" }]);
  });

  it("dedupes bridge snapshot logs independently for each transport", () => {
    const logStartup = vi.fn();
    const runtime = createBridgeRuntime({ logStartup });
    const snapshot = createSnapshot();

    runtime.setLastSnapshot(snapshot, "http");
    runtime.setLastSnapshot(snapshot, "file");
    runtime.setLastSnapshot(snapshot, "http");
    runtime.setLastSnapshot(snapshot, "file");

    expect(logStartup).toHaveBeenCalledTimes(2);
    expect(logStartup.mock.calls.map((call) => call[1].transport)).toEqual(["http", "file"]);
  });
});
