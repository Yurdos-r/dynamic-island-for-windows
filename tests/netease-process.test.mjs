import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { createNeteaseProcessRuntime } = require("../src/main/netease/process-webcmd");

function createRuntime(stdout = "cloudmusic.exe   1234 Console", startAt = 1000) {
  let clock = startAt;
  const runTextCommand = vi.fn(async () => ({ ok: true, stdout, stderr: "", error: "" }));
  const runtime = createNeteaseProcessRuntime({
    runTextCommand,
    env: {},
    now: () => clock,
    runningCacheMs: 5000
  });
  return {
    runtime,
    runTextCommand,
    advance: (ms) => {
      clock += ms;
    }
  };
}

describe("netease process runtime isRunning cache", () => {
  it("runs tasklist once per cache window", async () => {
    const { runtime, runTextCommand, advance } = createRuntime();

    expect(await runtime.isRunning()).toBe(true);
    advance(4999);
    expect(await runtime.isRunning()).toBe(true);
    expect(runTextCommand).toHaveBeenCalledTimes(1);

    advance(1);
    await runtime.isRunning();
    expect(runTextCommand).toHaveBeenCalledTimes(2);
  });

  it("shares one tasklist run between concurrent callers", async () => {
    const { runtime, runTextCommand } = createRuntime("INFO: No tasks are running");

    const results = await Promise.all([runtime.isRunning(), runtime.isRunning(), runtime.isRunning()]);

    expect(results).toEqual([false, false, false]);
    expect(runTextCommand).toHaveBeenCalledTimes(1);
  });

  it("accepts a known state without spawning", async () => {
    const { runtime, runTextCommand } = createRuntime("INFO: No tasks are running");

    runtime.noteRunning(true);

    expect(await runtime.isRunning()).toBe(true);
    expect(runTextCommand).not.toHaveBeenCalled();
  });
});

describe("netease process runtime with pushed process state", () => {
  it("answers from the helper's process topic without tasklist, and falls back when it goes away", async () => {
    const { runtime, runTextCommand, advance } = createRuntime("INFO: No tasks are running");

    runtime.setProcessState({ cloudmusic: true, exePath: "" });
    advance(60000);
    expect(await runtime.isRunning()).toBe(true);

    runtime.setProcessState({ cloudmusic: false, exePath: "" });
    advance(60000);
    expect(await runtime.isRunning()).toBe(false);
    expect(runTextCommand).not.toHaveBeenCalled();

    runtime.clearProcessState();
    expect(await runtime.isRunning()).toBe(false);
    expect(runTextCommand).toHaveBeenCalledTimes(1);
  });
});

describe("netease process runtime fed only by island-helper", () => {
  it("never runs tasklist, before the first value or while the helper restarts", async () => {
    const runTextCommand = vi.fn(async () => ({ ok: true, stdout: "cloudmusic.exe", stderr: "", error: "" }));
    const runtime = createNeteaseProcessRuntime({ runTextCommand, env: {}, processStatePushed: true });

    expect(await runtime.isRunning()).toBe(false);
    runtime.setProcessState({ cloudmusic: true });
    expect(await runtime.isRunning()).toBe(true);
    runtime.clearProcessState();
    expect(await runtime.isRunning()).toBe(false);
    expect(runTextCommand).not.toHaveBeenCalled();
  });
});
