import childProcess from "node:child_process";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const spawnCounter = require("../src/main/diagnostics/spawn-counter");

function runNode(method) {
  return new Promise((resolve, reject) => {
    if (method === "spawn") {
      const child = childProcess.spawn(process.execPath, ["-e", ""], { windowsHide: true });
      child.on("error", reject);
      child.on("exit", resolve);
      return;
    }

    childProcess.execFile(process.execPath, ["-e", ""], { windowsHide: true }, (error) => (error ? reject(error) : resolve()));
  });
}

describe("spawn counter", () => {
  afterEach(() => {
    spawnCounter.uninstall();
    vi.useRealTimers();
  });

  it("stays disabled unless ISLAND_COUNT_SPAWNS=1", () => {
    expect(spawnCounter.install({})).toBe(false);
    expect(spawnCounter.isInstalled()).toBe(false);
  });

  it("counts spawn and execFile calls by executable name", async () => {
    expect(spawnCounter.install({ ISLAND_COUNT_SPAWNS: "1" })).toBe(true);

    await runNode("spawn");
    await runNode("execFile");

    const nodeName = spawnCounter.getCommandName("spawn", process.execPath);
    expect(spawnCounter.takeCounts()).toEqual({ total: 2, byCommand: { [nodeName]: 2 } });
    expect(spawnCounter.takeCounts()).toEqual({ total: 0, byCommand: {} });
  });

  it("normalizes exec command lines and quoted paths", () => {
    expect(spawnCounter.getCommandName("exec", "tasklist.exe /FI x")).toBe("tasklist.exe");
    expect(spawnCounter.getCommandName("execFile", "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\PowerShell.exe")).toBe("powershell.exe");
    expect(spawnCounter.getCommandName("exec", "\"C:\\Program Files\\x\\a b.exe\" --flag")).toBe("a b.exe");
  });

  it("reports counts on an interval through the provided logger", () => {
    vi.useFakeTimers();
    spawnCounter.install({ ISLAND_COUNT_SPAWNS: "1" });
    const log = vi.fn();

    expect(spawnCounter.startReporting(log, 1000)).toBe(true);
    vi.advanceTimersByTime(1000);

    expect(log).toHaveBeenCalledWith("spawn-count", expect.objectContaining({ total: 0, byCommand: {} }));
  });
});
