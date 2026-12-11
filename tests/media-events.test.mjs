import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { createMediaPollingOrchestrator } = require("../src/main/media/media-polling-orchestrator");
const { createFileChangeWatcher } = require("../src/main/media/file-change-watcher");
const { clearCachedReads, createNeteaseHistoryReader, safeReadJson } = require("../src/main/netease/cache-reader");

afterEach(() => {
  vi.useRealTimers();
});

function createOrchestrator(overrides = {}) {
  const sent = [];
  const runtime = { state: { pollInFlight: false, pollTimer: undefined } };
  const queryMediaSnapshot = vi.fn(async () => ({ active: false, source: "windows-media-session" }));
  const inflinkBridge = { start: vi.fn(async () => {}), stop: vi.fn(), getLastSnapshotAt: vi.fn(() => 0) };
  const nativeMediaSession = { start: vi.fn(), stop: vi.fn() };
  const options = {
    runtime,
    inflinkBridge,
    nativeMediaSession,
    queryMediaSnapshot,
    sendMediaSnapshot: (snapshot) => sent.push(snapshot),
    pollInterval: 300,
    eventDriven: true,
    bridgeSnapshotMaxAgeMs: 8000,
    ...overrides
  };
  return { polling: createMediaPollingOrchestrator(options), queryMediaSnapshot, inflinkBridge, sent };
}

describe("media updates in event mode", () => {
  it("runs once at start and then only when asked", async () => {
    vi.useFakeTimers();
    const { polling, queryMediaSnapshot } = createOrchestrator();

    polling.start();
    await vi.advanceTimersByTimeAsync(10000);
    expect(queryMediaSnapshot).toHaveBeenCalledTimes(1);

    polling.requestPoll();
    polling.requestPoll();
    polling.requestPoll();
    await vi.advanceTimersByTimeAsync(0);
    expect(queryMediaSnapshot).toHaveBeenCalledTimes(2);
    polling.stop();
  });

  it("still polls every interval in legacy mode", async () => {
    vi.useFakeTimers();
    const { polling, queryMediaSnapshot } = createOrchestrator({ eventDriven: false });

    polling.start();
    await vi.advanceTimersByTimeAsync(3000);
    expect(queryMediaSnapshot).toHaveBeenCalledTimes(11);
    polling.stop();
  });

  it("runs one more update when a request arrives during an update", async () => {
    let release;
    const { polling, queryMediaSnapshot } = createOrchestrator();
    queryMediaSnapshot.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));

    polling.start();
    void polling.poll();
    void polling.poll();
    expect(queryMediaSnapshot).toHaveBeenCalledTimes(1);

    release({ active: false });
    await vi.waitFor(() => expect(queryMediaSnapshot).toHaveBeenCalledTimes(2));
    polling.stop();
  });

  it("re-checks when the bridge snapshot it showed would expire", async () => {
    vi.useFakeTimers({ now: 100000 });
    const { polling, queryMediaSnapshot, inflinkBridge } = createOrchestrator();
    queryMediaSnapshot.mockResolvedValueOnce({ active: true, source: "inflink-bridge" });
    inflinkBridge.getLastSnapshotAt.mockReturnValue(99000);

    polling.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(queryMediaSnapshot).toHaveBeenCalledTimes(1);

    // Expires at 99000 + 8000; the re-check runs 100 ms after that.
    await vi.advanceTimersByTimeAsync(7000);
    expect(queryMediaSnapshot).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(queryMediaSnapshot).toHaveBeenCalledTimes(2);

    // Inactive now: no further timers.
    await vi.advanceTimersByTimeAsync(60000);
    expect(queryMediaSnapshot).toHaveBeenCalledTimes(2);
    polling.stop();
  });

  it("refreshes on an interval only while asked to (NetEase running)", async () => {
    vi.useFakeTimers();
    const { polling, queryMediaSnapshot } = createOrchestrator();

    polling.start();
    polling.setRefreshWhile(true, 5000);
    await vi.advanceTimersByTimeAsync(15000);
    expect(queryMediaSnapshot).toHaveBeenCalledTimes(4);

    polling.setRefreshWhile(false);
    await vi.advanceTimersByTimeAsync(15000);
    expect(queryMediaSnapshot).toHaveBeenCalledTimes(4);
    polling.stop();
  });

  it("stops every timer on stop", async () => {
    vi.useFakeTimers();
    const { polling, queryMediaSnapshot } = createOrchestrator();

    polling.start();
    polling.setRefreshWhile(true, 1000);
    polling.pollSoon(500);
    polling.requestPoll();
    polling.stop();
    await vi.advanceTimersByTimeAsync(10000);
    expect(queryMediaSnapshot).toHaveBeenCalledTimes(1);
  });
});

describe("file change watcher", () => {
  function createFakeWatch() {
    const watchers = [];
    const watch = vi.fn((dir, _options, listener) => {
      if (dir === "missing") {
        throw Object.assign(new Error("no such dir"), { code: "ENOENT" });
      }
      const watcher = new EventEmitter();
      watcher.dir = dir;
      watcher.fire = (name) => listener("change", name);
      watcher.close = vi.fn();
      watchers.push(watcher);
      return watcher;
    });
    return { watch, watchers };
  }

  it("calls onChange once per burst of matching changes and ignores other files", async () => {
    vi.useFakeTimers();
    const { watch, watchers } = createFakeWatch();
    const onChange = vi.fn();
    const logStartup = vi.fn();
    const watcher = createFileChangeWatcher({
      watch,
      onChange,
      logStartup,
      delayMs: 300,
      targets: [
        { dir: "webdata/file", names: ["playingList", "fmPlay"] },
        { dir: "missing", names: ["webdb.dat"] }
      ]
    });

    expect(watcher.start()).toBe(true);
    expect(logStartup).toHaveBeenCalledWith("file-watch-unavailable", { dir: "missing", error: "ENOENT" });

    watchers[0].fire("cache.tmp");
    await vi.advanceTimersByTimeAsync(1000);
    expect(onChange).not.toHaveBeenCalled();

    watchers[0].fire("playinglist");
    watchers[0].fire("fmPlay");
    await vi.advanceTimersByTimeAsync(299);
    expect(onChange).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onChange).toHaveBeenCalledTimes(1);

    watcher.stop();
    expect(watchers[0].close).toHaveBeenCalled();
    expect(watcher.active).toBe(false);
  });
});

describe("NetEase cache reads", () => {
  it("re-reads a JSON cache file only after it changes", () => {
    clearCachedReads();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "island-netease-"));
    const file = path.join(dir, "playingList");
    fs.writeFileSync(file, JSON.stringify({ list: [1] }));
    const readSpy = vi.spyOn(fs, "readFileSync");

    const first = safeReadJson(file);
    expect(safeReadJson(file)).toBe(first);
    expect(readSpy).toHaveBeenCalledTimes(1);

    fs.writeFileSync(file, JSON.stringify({ list: [1, 2] }));
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
    expect(safeReadJson(file)).toEqual({ list: [1, 2] });
    expect(readSpy).toHaveBeenCalledTimes(2);

    readSpy.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("queries the history database again only when it or its WAL changes", () => {
    clearCachedReads();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "island-netease-"));
    const webDbPath = path.join(dir, "webdb.dat");
    fs.writeFileSync(webDbPath, "db");
    const playtime = Date.now();
    const all = vi.fn(() => [
      { playtime, jsonStr: JSON.stringify({ id: "1", track: { id: 1, name: "Song", artists: [{ name: "A" }], duration: 200000 } }) }
    ]);
    class FakeDatabase {
      prepare() {
        return { all };
      }
      close() {}
    }
    const reader = createNeteaseHistoryReader({ sqliteDatabaseSync: FakeDatabase });

    reader.pickHistoryTrack(webDbPath);
    reader.pickHistoryTrack(webDbPath);
    expect(all).toHaveBeenCalledTimes(1);

    fs.writeFileSync(`${webDbPath}-wal`, "wal");
    reader.pickHistoryTrack(webDbPath);
    expect(all).toHaveBeenCalledTimes(2);

    fs.rmSync(dir, { recursive: true, force: true });
  });
});
