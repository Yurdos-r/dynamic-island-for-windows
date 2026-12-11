import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { createNeteaseProcessRuntime } = require("../src/main/netease/process-webcmd");

describe("netease process runtime", () => {
  it("follows island-helper's process state and never starts a process to find out", async () => {
    const runTextCommand = vi.fn(async () => ({ ok: true, stdout: "cloudmusic.exe", stderr: "", error: "" }));
    const runtime = createNeteaseProcessRuntime({ runTextCommand, env: {} });

    expect(await runtime.isRunning()).toBe(false);

    runtime.setProcessState({ cloudmusic: true, exePath: "" });
    expect(await runtime.isRunning()).toBe(true);

    runtime.setProcessState({ cloudmusic: false, exePath: "" });
    expect(await runtime.isRunning()).toBe(false);

    // The SMTC session can vouch for it too.
    runtime.noteRunning(true);
    expect(await runtime.isRunning()).toBe(true);

    // Helper gone: unknown counts as not running.
    runtime.clearProcessState();
    expect(await runtime.isRunning()).toBe(false);
    expect(runTextCommand).not.toHaveBeenCalled();
  });

  it("uses the exe path the helper reports for --webcmd", async () => {
    const runTextCommand = vi.fn(async () => ({ ok: true, stdout: "", stderr: "", error: "" }));
    const runtime = createNeteaseProcessRuntime({ runTextCommand, env: {} });

    runtime.setProcessState({ cloudmusic: true, exePath: process.execPath });
    await runtime.runWebCommand({ cmd: "seek", value: 3 });

    expect(runTextCommand).toHaveBeenCalledTimes(1);
    expect(runTextCommand.mock.calls[0][0]).toBe(process.execPath);
    expect(runTextCommand.mock.calls[0][1][0]).toBe('--webcmd={"cmd":"seek","value":3}');
  });
});
