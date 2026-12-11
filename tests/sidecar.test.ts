import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { PassThrough } from "node:stream";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSidecar, type SidecarListener } from "../src/main/native/sidecar";
import {
  createSidecarClipboardListener,
  createSidecarMediaSession,
  createSidecarTaskbarWatch
} from "../src/main/native/sidecar-sources";

class FakeChild extends EventEmitter {
  pid = 4242;
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  written: any[] = [];
  killed = false;

  constructor() {
    super();
    this.stdin.setEncoding("utf8");
    let buffer = "";
    this.stdin.on("data", (chunk: string) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        this.written.push(JSON.parse(buffer.slice(0, index)));
        buffer = buffer.slice(index + 1);
      }
    });
  }

  emitLine(message: unknown) {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }

  hello(protocol = 1) {
    this.emitLine({ t: "hello", v: { protocol, version: "0.1.0", topics: [], pid: this.pid } });
  }

  kill() {
    this.killed = true;
    this.exit(1);
    return true;
  }

  exit(code: number | null = 0) {
    this.emit("exit", code, null);
  }
}

function setup(overrides: Record<string, unknown> = {}) {
  const children: FakeChild[] = [];
  const logs: Array<[string, unknown]> = [];
  const spawn = vi.fn(() => {
    const child = new FakeChild();
    children.push(child);
    return child;
  });
  const sidecar = createSidecar({
    exePath: "island-helper.exe",
    spawn: spawn as any,
    logStartup: (event, details) => logs.push([event, details]),
    ...overrides
  });
  return { sidecar, spawn, children, logs };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function listener(): SidecarListener & { values: any[]; downs: number } {
  const result = {
    values: [] as any[],
    downs: 0,
    onValue(value: any) {
      result.values.push(value);
    },
    onDown() {
      result.downs += 1;
    }
  };
  return result;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("sidecar client", () => {
  it("spawns on the first subscribe and subscribes every topic after hello", async () => {
    const { sidecar, spawn, children } = setup();
    const media = listener();
    const clipboard = listener();

    sidecar.subscribe("media", media);
    sidecar.subscribe("clipboard", clipboard);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(sidecar.ready).toBe(false);

    children[0].hello();
    await flush();

    expect(sidecar.ready).toBe(true);
    expect(children[0].written).toEqual([{ id: 1, cmd: "subscribe", topics: ["media", "clipboard"] }]);

    children[0].emitLine({ t: "media", v: { active: true, title: "Song" } });
    children[0].emitLine({ t: "clipboard", v: { initial: true } });
    await flush();

    expect(media.values).toEqual([{ active: true, title: "Song" }]);
    expect(clipboard.values).toEqual([{ initial: true }]);
  });

  it("gives a second listener the cached value and unsubscribes when the last one leaves", async () => {
    const { sidecar, children } = setup();
    const first = listener();
    const second = listener();

    const unsubscribeFirst = sidecar.subscribe("gpu", first);
    children[0].hello();
    children[0].emitLine({ t: "gpu", v: { gpuPercent: 12 } });
    await flush();

    const unsubscribeSecond = sidecar.subscribe("gpu", second);
    expect(second.values).toEqual([{ gpuPercent: 12 }]);

    unsubscribeFirst();
    expect(children[0].written.filter((m) => m.cmd === "unsubscribe")).toEqual([]);
    unsubscribeSecond();
    await flush();
    expect(children[0].written.at(-1)).toMatchObject({ cmd: "unsubscribe", topics: ["gpu"] });

    children[0].emitLine({ t: "gpu", v: { gpuPercent: 40 } });
    await flush();
    expect(first.values).toHaveLength(1);
  });

  it("answers requests by id and fails them when the helper is not running", async () => {
    const { sidecar, children } = setup();

    await expect(sidecar.request("ping")).resolves.toMatchObject({ ok: false, transportError: true });

    sidecar.subscribe("media", listener());
    children[0].hello();
    await flush();

    const answer = sidecar.request("media.control", { action: "toggle-play" });
    await flush();
    const sent = children[0].written.at(-1);
    expect(sent).toMatchObject({ cmd: "media.control", action: "toggle-play" });

    children[0].emitLine({ t: "result", id: sent.id, ok: true, transport: "native-gsmtc-helper" });
    await expect(answer).resolves.toEqual({ id: sent.id, ok: true, transport: "native-gsmtc-helper" });
  });

  it("times out unanswered requests", async () => {
    vi.useFakeTimers();
    const { sidecar, children } = setup({ requestTimeoutMs: 100 });
    sidecar.subscribe("media", listener());
    children[0].hello();
    await vi.advanceTimersByTimeAsync(0);

    const answer = sidecar.request("ping");
    await vi.advanceTimersByTimeAsync(150);
    await expect(answer).resolves.toMatchObject({ ok: false, transportError: true });
  });

  it("notifies listeners, settles requests and restarts with backoff when the helper exits", async () => {
    vi.useFakeTimers();
    const { sidecar, spawn, children } = setup({ minRestartDelayMs: 1000, maxRestartDelayMs: 4000 });
    const privacy = listener();
    sidecar.subscribe("privacy", privacy);
    children[0].hello();
    await vi.advanceTimersByTimeAsync(0);

    const answer = sidecar.request("ping");
    children[0].exit(3);
    expect(privacy.downs).toBe(1);
    await expect(answer).resolves.toMatchObject({ ok: false, transportError: true });
    expect(sidecar.ready).toBe(false);

    await vi.advanceTimersByTimeAsync(999);
    expect(spawn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(spawn).toHaveBeenCalledTimes(2);

    children[1].hello();
    await vi.advanceTimersByTimeAsync(0);
    expect(children[1].written[0]).toMatchObject({ cmd: "subscribe", topics: ["privacy"] });

    // Second crash soon after: the delay doubles.
    children[1].exit(1);
    await vi.advanceTimersByTimeAsync(1999);
    expect(spawn).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(spawn).toHaveBeenCalledTimes(3);
  });

  it("kills a helper that never says hello", async () => {
    vi.useFakeTimers();
    const { sidecar, children, logs } = setup({ helloTimeoutMs: 500, minRestartDelayMs: 1000 });
    sidecar.subscribe("media", listener());

    await vi.advanceTimersByTimeAsync(500);
    expect(children[0].killed).toBe(true);
    expect(logs.map(([event]) => event)).toContain("sidecar-hello-timeout");
  });

  it("disables itself on a protocol mismatch instead of restarting", async () => {
    vi.useFakeTimers();
    const { sidecar, spawn, children, logs } = setup({ minRestartDelayMs: 100 });
    sidecar.subscribe("media", listener());
    children[0].hello(2);
    await vi.advanceTimersByTimeAsync(1000);

    expect(sidecar.disabled).toBe(true);
    expect(sidecar.ready).toBe(false);
    expect(children[0].killed).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(logs.map(([event]) => event)).toContain("sidecar-protocol-mismatch");
    expect(sidecar.start()).toBe(false);
  });

  it("closes stdin on stop and does not restart", async () => {
    vi.useFakeTimers();
    const { sidecar, spawn, children } = setup({ minRestartDelayMs: 100 });
    const media = listener();
    sidecar.subscribe("media", media);
    children[0].hello();
    await vi.advanceTimersByTimeAsync(0);

    const ended = vi.fn();
    children[0].stdin.on("finish", ended);
    sidecar.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(ended).toHaveBeenCalled();

    children[0].exit(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(media.downs).toBe(0);
  });
});

describe("sidecar sources", () => {
  it("clipboard: ready on the subscribe-time state, text forwarded, excluded content never forwarded", async () => {
    const { sidecar, children } = setup();
    const onText = vi.fn();
    const onReady = vi.fn();
    const onUnavailable = vi.fn();
    const clipboard = createSidecarClipboardListener({ sidecar, onText, onReady, onUnavailable });

    expect(clipboard.start()).toBe(true);
    children[0].hello();
    children[0].emitLine({ t: "clipboard", v: { initial: true, sequence: 1 } });
    children[0].emitLine({ t: "clipboard", v: { excluded: true, sequence: 2 } });
    children[0].emitLine({ t: "clipboard", v: { text: "hello", sequence: 3, transport: "win32-clipboard-listener" } });
    await flush();

    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onText).toHaveBeenCalledTimes(1);
    expect(onText).toHaveBeenCalledWith("hello", "win32-clipboard-listener");

    children[0].exit(1);
    expect(onUnavailable).toHaveBeenCalledWith("helper-exit");
    clipboard.stop();
    sidecar.stop();
  });

  it("clipboard: reports unavailable when the helper never becomes ready", async () => {
    vi.useFakeTimers();
    const { sidecar } = setup({ helloTimeoutMs: 60000 });
    const onUnavailable = vi.fn();
    createSidecarClipboardListener({ sidecar, onUnavailable, readyTimeoutMs: 300 }).start();

    await vi.advanceTimersByTimeAsync(300);
    expect(onUnavailable).toHaveBeenCalledWith("ready-timeout");
  });

  it("taskbar: change-only values do not expire, and a dead helper means visible", async () => {
    const { sidecar, children } = setup();
    const onUpdate = vi.fn();
    const taskbar = createSidecarTaskbarWatch({ sidecar, onUpdate });

    taskbar.start();
    children[0].hello();
    children[0].emitLine({ t: "taskbar", v: { left: 1, right: 9, top: 900, bottom: 950, width: 8, visible: false } });
    await flush();

    expect(taskbar.getSnapshot()).toMatchObject({ available: true, visible: false, width: 8, nativeReady: true });

    children[0].exit(1);
    expect(onUpdate).toHaveBeenLastCalledWith({ available: false, visible: true, nativeReady: false });
  });

  it("media: no PowerShell fallback while waiting, control results mapped", async () => {
    const { sidecar, children } = setup();
    const media = createSidecarMediaSession({ sidecar });

    media.start();
    expect(media.getSnapshot()).toMatchObject({ available: false, active: false, nativeUnavailable: true });

    const notRunning = await createSidecarMediaSession({ sidecar: setup().sidecar }).control("toggle-play");
    expect(notRunning).toMatchObject({ ok: false, available: false, active: false, action: "toggle-play" });

    children[0].hello();
    children[0].emitLine({ t: "media", v: { available: true, active: true, title: "Song", playing: true } });
    await flush();
    expect(media.getSnapshot()).toMatchObject({ active: true, title: "Song" });

    const pending = media.sendMediaKey("next-track");
    await flush();
    const sent = children[0].written.at(-1);
    expect(sent).toMatchObject({ cmd: "media.key", action: "next-track" });
    children[0].emitLine({ t: "result", id: sent.id, ok: true, action: "next-track", transport: "media-key" });
    await expect(pending).resolves.toMatchObject({ ok: true, available: true, transport: "media-key" });

    const seek = media.control("seek", 41.6);
    await flush();
    expect(children[0].written.at(-1)).toMatchObject({ cmd: "media.control", action: "seek", positionSeconds: 42 });
    children[0].emitLine({ t: "result", id: children[0].written.at(-1).id, ok: false, active: false, error: "x" });
    await expect(seek).resolves.toMatchObject({ ok: false, available: true, active: false, error: "x" });
  });
});

// Runs the real helper when it has been built (npm run build:native).
const helperPath = path.resolve(__dirname, "../native/island-helper/target/release/island-helper.exe");
describe.skipIf(process.platform !== "win32" || !existsSync(helperPath))("island-helper.exe", () => {
  it("says hello, publishes subscribed topics, answers commands and exits on stop", async () => {
    const sidecar = createSidecar({ exePath: helperPath });
    const values: any[] = [];
    sidecar.subscribe("keyboard", { onValue: (value) => values.push(value) });

    await vi.waitFor(() => expect(values.length).toBeGreaterThan(0), { timeout: 5000 });
    expect(typeof values[0].capsLock).toBe("boolean");
    expect(typeof values[0].numLock).toBe("boolean");

    await expect(sidecar.request("ping")).resolves.toMatchObject({ ok: true, pong: true });
    // "seek" has no media key, so this never touches the user's playback.
    await expect(sidecar.request("media.key", { action: "seek" })).resolves.toMatchObject({ ok: false });

    // The agents topic only reads the user's agent logs; with the webhook
    // off (port 0) it opens no socket.
    await expect(sidecar.request("agents.configure", { webhookPort: 0 })).resolves.toMatchObject({ ok: true, webhook: "off" });
    const agents: any[] = [];
    sidecar.subscribe("agents", { onValue: (value) => agents.push(value) });
    await vi.waitFor(() => expect(agents.length).toBeGreaterThan(0), { timeout: 15_000 });
    expect(Array.isArray(agents[0].agents)).toBe(true);
    expect(agents[0].sources.map((s: any) => s.kind)).toEqual(["claude", "codex", "t3", "antigravity", "deepseek", "zcode"]);

    const pid = sidecar.pid!;
    sidecar.stop();
    await vi.waitFor(
      () => {
        expect(() => process.kill(pid, 0)).toThrow();
      },
      { timeout: 3000 }
    );
    // The agents topic's first pass reads the tails of real agent logs, which
    // can take seconds while the rest of the suite loads the machine.
  }, 20_000);
});
