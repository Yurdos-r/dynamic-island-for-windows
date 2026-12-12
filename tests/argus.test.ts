import { EventEmitter } from "node:events";
import readline from "node:readline";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createArgusSource,
  findArgusExecutable,
  normalizeArgusOverview,
  parseToolResult,
  type ArgusReadings,
  type ArgusSource
} from "../src/main/argus";
import { createSystemMonitor, type SystemProbe } from "../src/main/system-monitor";
import { formatSystemFooterDetail, normalizeSystemSnapshot } from "../src/renderer/system-view";
import type { SystemSnapshot } from "../src/shared/contracts";

// Trimmed from a real Argus 0.8.0 get_overview answer.
const OVERVIEW = {
  sampleAgeSeconds: 0.2,
  cpu: { usagePercent: 8.0, packageCelsius: null, packageWatts: 20.2 },
  memory: { totalMiB: 16159.9, usedMiB: 9796.0, usedPercent: 60.6 },
  gpus: [{ usagePercent: 4.0, celsius: 52.9 }],
  disks: [{ volumes: ["C:", "D:"], activePercent: 9.5 }]
};

function toolResult(value: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(value) }], isError: false };
}

describe("normalizeArgusOverview", () => {
  it("maps the readings the island shows", () => {
    expect(normalizeArgusOverview(OVERVIEW)).toEqual({
      cpuPercent: 8,
      memoryUsedGb: 9.6,
      memoryTotalGb: 15.8,
      memoryPercent: 61,
      gpuPercent: 4,
      gpuCelsius: 53,
      cpuWatts: 20
    });
  });

  it("rejects a stale sample and missing essentials", () => {
    expect(normalizeArgusOverview({ ...OVERVIEW, sampleAgeSeconds: 30 })).toBeUndefined();
    expect(normalizeArgusOverview({ ...OVERVIEW, cpu: {} })).toBeUndefined();
    expect(normalizeArgusOverview({ ...OVERVIEW, memory: { totalMiB: 0, usedMiB: 0 } })).toBeUndefined();
    expect(normalizeArgusOverview(null)).toBeUndefined();
  });

  it("takes the busiest GPU and drops implausible values", () => {
    const readings = normalizeArgusOverview({
      ...OVERVIEW,
      cpu: { usagePercent: 140, packageCelsius: 400, packageWatts: -1 },
      gpus: [{ usagePercent: 12, celsius: 0 }, { usagePercent: 70, celsius: 61.4 }, { usagePercent: "n/a" }]
    });
    expect(readings).toMatchObject({ cpuPercent: 100, gpuPercent: 70, gpuCelsius: 61 });
    expect(readings).not.toHaveProperty("cpuCelsius");
    expect(readings).not.toHaveProperty("cpuWatts");
  });

  it("leaves the GPU out when Argus lists none", () => {
    expect(normalizeArgusOverview({ ...OVERVIEW, gpus: [] })).not.toHaveProperty("gpuPercent");
  });
});

describe("parseToolResult", () => {
  it("reads JSON text content, structured content, and rejects errors", () => {
    expect(parseToolResult(toolResult({ a: 1 }))).toEqual({ a: 1 });
    expect(parseToolResult({ structuredContent: { b: 2 }, content: [] })).toEqual({ b: 2 });
    expect(parseToolResult({ isError: true, content: [{ type: "text", text: "{}" }] })).toBeUndefined();
    expect(parseToolResult({ content: [{ type: "text", text: "not json" }] })).toBeUndefined();
    expect(parseToolResult(undefined)).toBeUndefined();
  });
});

describe("findArgusExecutable", () => {
  it("checks the per-machine and per-user install folders", () => {
    const env = { ProgramFiles: "C:\\Program Files", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" };
    expect(findArgusExecutable(env, (file) => file === "C:\\Program Files\\Argus\\argus.exe")).toBe("C:\\Program Files\\Argus\\argus.exe");
    expect(findArgusExecutable(env, (file) => file === "C:\\Users\\u\\AppData\\Local\\Programs\\Argus\\argus.exe")).toBe(
      "C:\\Users\\u\\AppData\\Local\\Programs\\Argus\\argus.exe"
    );
    expect(findArgusExecutable(env, () => false)).toBeUndefined();
  });
});

type Reply = Record<string, unknown> | undefined;

// A stand-in for `argus.exe --mcp`: answers each JSON-RPC request with handler().
function createFakeArgus(handler: (message: Record<string, any>) => Reply) {
  const children: Array<EventEmitter & { stdin: PassThrough; stdout: PassThrough; kill: () => boolean; received: any[] }> = [];
  const spawn = vi.fn(() => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      received: [] as any[],
      kill: () => {
        setImmediate(() => child.emit("exit", null, "SIGTERM"));
        return true;
      }
    });
    readline.createInterface({ input: stdin }).on("line", (line) => {
      const message = JSON.parse(line);
      child.received.push(message);
      if (message.id === undefined) {
        return;
      }
      const reply = handler(message);
      if (reply) {
        stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, ...reply })}\n`);
      }
    });
    children.push(child);
    return child;
  });
  return { spawn, children };
}

function standardHandler(overview: unknown = OVERVIEW) {
  return (message: Record<string, any>): Reply => {
    if (message.method === "initialize") {
      return { result: { protocolVersion: "2025-06-18", serverInfo: { name: "argus", version: "0.8.0" }, capabilities: {} } };
    }
    if (message.method === "tools/call" && message.params?.name === "get_overview") {
      return { result: toolResult(overview) };
    }
    return { error: { code: -32601, message: "unknown" } };
  };
}

describe("createArgusSource", () => {
  const sources: ArgusSource[] = [];
  afterEach(() => {
    sources.splice(0).forEach((source) => source.stop());
  });

  function makeSource(fake: ReturnType<typeof createFakeArgus>, extra: Record<string, unknown> = {}) {
    const logStartup = vi.fn();
    const source = createArgusSource({
      logStartup,
      findExecutable: () => "C:\\Program Files\\Argus\\argus.exe",
      spawn: fake.spawn as any,
      requestTimeoutMs: 200,
      minRestartDelayMs: 10,
      maxRestartDelayMs: 40,
      ...extra
    });
    sources.push(source);
    return { source, logStartup };
  }

  it("does the MCP handshake once and reuses one resident child", async () => {
    const fake = createFakeArgus(standardHandler());
    const { source } = makeSource(fake);
    source.start();

    await expect(source.readOverview()).resolves.toMatchObject({ cpuPercent: 8, gpuPercent: 4 });
    await expect(source.readOverview()).resolves.toMatchObject({ memoryTotalGb: 15.8 });

    expect(fake.spawn).toHaveBeenCalledTimes(1);
    expect(fake.spawn.mock.calls[0]).toEqual(["C:\\Program Files\\Argus\\argus.exe", ["--mcp"], expect.objectContaining({ windowsHide: true })]);
    const methods = fake.children[0].received.map((message) => message.method);
    expect(methods).toEqual(["initialize", "notifications/initialized", "tools/call", "tools/call"]);
  });

  it("reads nothing while stopped and kills the child on stop", async () => {
    const fake = createFakeArgus(standardHandler());
    const { source } = makeSource(fake);
    await expect(source.readOverview()).resolves.toBeUndefined();
    expect(fake.spawn).not.toHaveBeenCalled();

    source.start();
    await source.readOverview();
    const kill = vi.spyOn(fake.children[0], "kill");
    source.stop();
    expect(kill).toHaveBeenCalled();
    await expect(source.readOverview()).resolves.toBeUndefined();
  });

  it("falls back on a timeout, an error result or a stale sample", async () => {
    const silent = createFakeArgus((message) => (message.method === "initialize" ? standardHandler()(message) : undefined));
    const timeout = makeSource(silent);
    timeout.source.start();
    await expect(timeout.source.readOverview()).resolves.toBeUndefined();
    expect(timeout.logStartup).toHaveBeenCalledWith("argus-unavailable", expect.objectContaining({ reason: "timeout" }));

    const failing = createFakeArgus((message) =>
      message.method === "initialize" ? standardHandler()(message) : { result: { isError: true, content: [] } }
    );
    const errorResult = makeSource(failing);
    errorResult.source.start();
    await expect(errorResult.source.readOverview()).resolves.toBeUndefined();

    const stale = makeSource(createFakeArgus(standardHandler({ ...OVERVIEW, sampleAgeSeconds: 60 })));
    stale.source.start();
    await expect(stale.source.readOverview()).resolves.toBeUndefined();
  });

  it("restarts a child that exits, with a backoff", async () => {
    const fake = createFakeArgus(standardHandler());
    const { source } = makeSource(fake);
    source.start();
    await source.readOverview();

    fake.children[0].emit("exit", 1, null);
    await expect(source.readOverview()).resolves.toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 30));
    await expect(source.readOverview()).resolves.toMatchObject({ cpuPercent: 8 });
    expect(fake.spawn).toHaveBeenCalledTimes(2);
  });

  it("logs once and spawns nothing when Argus is not installed", async () => {
    const fake = createFakeArgus(standardHandler());
    const { source, logStartup } = makeSource(fake, { findExecutable: () => undefined });
    source.start();
    await expect(source.readOverview()).resolves.toBeUndefined();
    await expect(source.readOverview()).resolves.toBeUndefined();
    expect(fake.spawn).not.toHaveBeenCalled();
    expect(logStartup.mock.calls.filter(([event]) => event === "argus-not-found")).toHaveLength(1);
  });
});

describe("system monitor with the Argus source", () => {
  function createProbe(gpuPercent: number | undefined) {
    const probe = {
      start: vi.fn(),
      stop: vi.fn(),
      getGpuPercent: vi.fn(() => gpuPercent),
      getDiskItems: () => [{ name: "C:", size: 100 * 1024 ** 3, free: 40 * 1024 ** 3 }],
      setGpuNeeded: vi.fn((needed: boolean) => {
        if (needed) gpuPercent = undefined;
      })
    } satisfies SystemProbe;
    return probe;
  }

  function createFakeSource(readings: () => ArgusReadings | undefined): ArgusSource & { start: ReturnType<typeof vi.fn> } {
    return { start: vi.fn(), stop: vi.fn(), readOverview: vi.fn(async () => readings()) };
  }

  it("uses Argus while it answers, keeps disks built in, and pauses the helper's GPU", async () => {
    const snapshots: SystemSnapshot[] = [];
    const probe = createProbe(9);
    const argus = createFakeSource(() => normalizeArgusOverview(OVERVIEW));
    const monitor = createSystemMonitor({ probe, argus, emitSnapshot: (snapshot) => snapshots.push(snapshot) });
    monitor.setArgusEnabled(true);
    monitor.start();
    await vi.waitFor(() => expect(snapshots).toHaveLength(1));
    monitor.stop();

    expect(argus.start).toHaveBeenCalled();
    expect(snapshots[0]).toMatchObject({
      source: "argus",
      cpuPercent: 8,
      memoryPercent: 61,
      memoryUsedGb: 9.6,
      gpuPercent: 4,
      gpuCelsius: 53,
      cpuWatts: 20,
      diskPercent: 60,
      disks: [expect.objectContaining({ name: "C:", usedPercent: 60 })]
    });
    expect(probe.setGpuNeeded).toHaveBeenCalledWith(false);
  });

  it("falls back to built-in readings, keeping the last GPU value until the helper reports", async () => {
    const snapshots: SystemSnapshot[] = [];
    const probe = createProbe(undefined);
    let answer = true;
    const argus = createFakeSource(() => (answer ? normalizeArgusOverview(OVERVIEW) : undefined));
    const monitor = createSystemMonitor({ probe, argus, emitSnapshot: (snapshot) => snapshots.push(snapshot) });
    monitor.setArgusEnabled(true);
    monitor.start();
    await vi.waitFor(() => expect(snapshots).toHaveLength(1));

    // The next 1 s poll gets no answer from Argus.
    answer = false;
    await vi.waitFor(() => expect(snapshots.length).toBeGreaterThan(1), { timeout: 2500 });
    monitor.stop();

    const fallback = snapshots[snapshots.length - 1];
    expect(fallback.source).toBe("builtin");
    expect(fallback.gpuPercent).toBe(4);
    expect(fallback).not.toHaveProperty("gpuCelsius");
    expect(probe.setGpuNeeded).toHaveBeenLastCalledWith(true);
  });

  it("never asks Argus while the source is off", async () => {
    const snapshots: SystemSnapshot[] = [];
    const argus = createFakeSource(() => normalizeArgusOverview(OVERVIEW));
    const monitor = createSystemMonitor({ probe: createProbe(7), argus, emitSnapshot: (snapshot) => snapshots.push(snapshot) });
    monitor.start();
    await vi.waitFor(() => expect(snapshots).toHaveLength(1));
    monitor.stop();

    expect(argus.readOverview).not.toHaveBeenCalled();
    expect(argus.start).not.toHaveBeenCalled();
    expect(snapshots[0]).toMatchObject({ source: "builtin", gpuPercent: 7 });
  });
});

describe("system card footer", () => {
  it("shows the core count, or the Argus-only readings", () => {
    const base = normalizeSystemSnapshot({ coreCount: 20 });
    expect(formatSystemFooterDetail(base)).toBe("20 cores");
    expect(formatSystemFooterDetail(normalizeSystemSnapshot({ coreCount: 20, source: "argus", cpuWatts: 20, gpuCelsius: 53 }))).toBe(
      "Argus · CPU 20 W · GPU 53°C"
    );
    expect(formatSystemFooterDetail(normalizeSystemSnapshot({ source: "argus", cpuCelsius: 71, cpuWatts: 20 }))).toBe("Argus · CPU 71°C");
    expect(formatSystemFooterDetail(normalizeSystemSnapshot({ source: "argus" }))).toBe("Argus");
  });
});
