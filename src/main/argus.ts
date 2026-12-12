// Optional data source for the system monitor: Argus (a Windows task manager,
// dev.argus.taskmanager). Its `argus.exe --mcp` mode is an MCP server over
// stdio (JSON-RPC 2.0, one message per line). get_overview returns the readings
// the running Argus app already sampled, so a call costs about a millisecond.
//
// - One resident `argus.exe --mcp` child while the source is in use; never a
//   process per poll.
// - Every failure (not installed, the child exits, a timeout, an error result,
//   a stale sample) makes readOverview() resolve undefined, and the system
//   monitor falls back to its own readings for that tick.
// - A child that exits is restarted with a backoff (2 s doubling to 60 s); the
//   backoff resets after a successful read.
// - Only fields the island shows are read, and leniently: Argus is a separate
//   app, and its output may change between versions.
import childProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import type { LogStartup } from "./logger";
import { asRecord, errorMessage } from "./util";

export interface ArgusReadings {
  cpuPercent: number;
  memoryUsedGb: number;
  memoryTotalGb: number;
  memoryPercent: number;
  /** Busiest GPU, or undefined when Argus lists none. */
  gpuPercent?: number;
  cpuCelsius?: number;
  cpuWatts?: number;
  gpuCelsius?: number;
}

export interface ArgusSource {
  start(): void;
  stop(): void;
  readOverview(): Promise<ArgusReadings | undefined>;
}

interface ChildLike {
  stdin: NodeJS.WritableStream & { on(event: "error", listener: (error: Error) => void): unknown };
  stdout: NodeJS.ReadableStream;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

type SpawnFn = (command: string, args: string[], options: Record<string, unknown>) => ChildLike;

export interface ArgusSourceOptions {
  logStartup?: LogStartup;
  /** Resolves the path of argus.exe; undefined when Argus is not installed. */
  findExecutable?: () => string | undefined;
  spawn?: SpawnFn;
  requestTimeoutMs?: number;
  minRestartDelayMs?: number;
  maxRestartDelayMs?: number;
}

const MCP_PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_REQUEST_TIMEOUT_MS = 2500;
const DEFAULT_MIN_RESTART_DELAY_MS = 2000;
const DEFAULT_MAX_RESTART_DELAY_MS = 60_000;
/** A sample older than this means the Argus app stopped sampling. */
const MAX_SAMPLE_AGE_SECONDS = 5;
const MAX_LINE_LENGTH = 1024 * 1024;
const MIB_PER_GB = 1024;

/** Where the Argus installer puts argus.exe (per machine or per user). */
export function findArgusExecutable(env: NodeJS.ProcessEnv = process.env, exists: (file: string) => boolean = fs.existsSync) {
  const roots = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA, env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, "Programs")];
  for (const root of roots) {
    if (!root) {
      continue;
    }
    const candidate = path.win32.join(root, "Argus", "argus.exe");
    if (exists(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function finiteNumber(value: unknown): number | undefined {
  const number = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(number) ? number : undefined;
}

function clampPercent(value: number) {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function roundTenth(value: number) {
  return Math.round(value * 10) / 10;
}

/** A plausible temperature in °C, rounded; undefined otherwise. */
function celsius(value: unknown) {
  const number = finiteNumber(value);
  return number !== undefined && number > 0 && number < 150 ? Math.round(number) : undefined;
}

/**
 * Maps get_overview's JSON to the readings the island shows. Undefined when the
 * sample is stale or the essential CPU and memory fields are missing.
 */
export function normalizeArgusOverview(raw: unknown): ArgusReadings | undefined {
  const overview = asRecord(raw);
  const age = finiteNumber(overview.sampleAgeSeconds);
  if (age !== undefined && age > MAX_SAMPLE_AGE_SECONDS) {
    return undefined;
  }

  const cpu = asRecord(overview.cpu);
  const memory = asRecord(overview.memory);
  const cpuPercent = finiteNumber(cpu.usagePercent);
  const totalMiB = finiteNumber(memory.totalMiB);
  const usedMiB = finiteNumber(memory.usedMiB);
  if (cpuPercent === undefined || totalMiB === undefined || usedMiB === undefined || totalMiB <= 0) {
    return undefined;
  }

  const readings: ArgusReadings = {
    cpuPercent: clampPercent(cpuPercent),
    memoryUsedGb: roundTenth(Math.max(0, usedMiB) / MIB_PER_GB),
    memoryTotalGb: roundTenth(totalMiB / MIB_PER_GB),
    memoryPercent: clampPercent((finiteNumber(memory.usedPercent) ?? (usedMiB / totalMiB) * 100))
  };

  const gpus = (Array.isArray(overview.gpus) ? overview.gpus : []).map(asRecord);
  const gpuUsage = gpus.map((gpu) => finiteNumber(gpu.usagePercent)).filter((value): value is number => value !== undefined);
  if (gpuUsage.length) {
    readings.gpuPercent = clampPercent(Math.max(...gpuUsage));
  }
  const gpuTemps = gpus.map((gpu) => celsius(gpu.celsius)).filter((value): value is number => value !== undefined);
  if (gpuTemps.length) {
    readings.gpuCelsius = Math.max(...gpuTemps);
  }

  const cpuCelsius = celsius(cpu.packageCelsius);
  if (cpuCelsius !== undefined) {
    readings.cpuCelsius = cpuCelsius;
  }
  const cpuWatts = finiteNumber(cpu.packageWatts);
  if (cpuWatts !== undefined && cpuWatts > 0 && cpuWatts < 1000) {
    readings.cpuWatts = Math.round(cpuWatts);
  }

  return readings;
}

/** The JSON text of an MCP tools/call result, parsed; undefined for an error result. */
export function parseToolResult(result: unknown): unknown {
  const record = asRecord(result);
  if (record.isError === true) {
    return undefined;
  }
  if (record.structuredContent && typeof record.structuredContent === "object") {
    return record.structuredContent;
  }
  const content = Array.isArray(record.content) ? record.content.map(asRecord) : [];
  const text = content.find((item) => item.type === "text" && typeof item.text === "string")?.text;
  if (typeof text !== "string") {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

interface Pending {
  resolve(value: unknown): void;
  timer: NodeJS.Timeout;
}

export function createArgusSource(options: ArgusSourceOptions = {}): ArgusSource {
  const logStartup = options.logStartup ?? (() => {});
  const findExecutable = options.findExecutable ?? (() => findArgusExecutable());
  const spawn: SpawnFn = options.spawn ?? ((command, args, spawnOptions) => childProcess.spawn(command, args, spawnOptions) as ChildLike);
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const minRestartDelayMs = options.minRestartDelayMs ?? DEFAULT_MIN_RESTART_DELAY_MS;
  const maxRestartDelayMs = options.maxRestartDelayMs ?? DEFAULT_MAX_RESTART_DELAY_MS;

  let running = false;
  let child: ChildLike | undefined;
  let lineReader: readline.Interface | undefined;
  let initialized: Promise<boolean> | undefined;
  let restartTimer: NodeJS.Timeout | undefined;
  let restartDelayMs = minRestartDelayMs;
  let nextId = 1;
  let loggedMissing = false;
  let lastFailure = "";
  const pending = new Map<number, Pending>();

  function logFailureOnce(reason: string, details?: unknown) {
    // A missing or idle Argus fails every second; log each kind of failure once.
    if (reason !== lastFailure) {
      lastFailure = reason;
      logStartup("argus-unavailable", { reason, ...(details !== undefined && { details }) });
    }
  }

  function settleAll() {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.resolve(undefined);
    }
  }

  function send(message: Record<string, unknown>) {
    try {
      child?.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
      return true;
    } catch (error) {
      logFailureOnce("write-failed", errorMessage(error));
      return false;
    }
  }

  function request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!child) {
      return Promise.resolve(undefined);
    }
    const id = nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        logFailureOnce("timeout", method);
        resolve(undefined);
      }, requestTimeoutMs);
      pending.set(id, { resolve, timer });
      if (!send({ id, method, params })) {
        clearTimeout(timer);
        pending.delete(id);
        resolve(undefined);
      }
    });
  }

  function handleLine(line: string) {
    if (!line.trim() || line.length > MAX_LINE_LENGTH) {
      return;
    }
    let message: Record<string, any>;
    try {
      message = asRecord(JSON.parse(line));
    } catch {
      return;
    }
    const id = typeof message.id === "number" ? message.id : undefined;
    const entry = id === undefined ? undefined : pending.get(id);
    if (!entry || id === undefined) {
      return;
    }
    clearTimeout(entry.timer);
    pending.delete(id);
    if (message.error) {
      logFailureOnce("rpc-error", asRecord(message.error).message);
      entry.resolve(undefined);
      return;
    }
    entry.resolve(message.result);
  }

  function killChild() {
    const current = child;
    child = undefined;
    initialized = undefined;
    lineReader?.close();
    lineReader = undefined;
    settleAll();
    if (current) {
      try {
        current.stdin.end();
        current.kill();
      } catch {
        // Already gone.
      }
    }
  }

  function scheduleRestart() {
    if (!running || restartTimer) {
      return;
    }
    const delay = restartDelayMs;
    restartDelayMs = Math.min(maxRestartDelayMs, restartDelayMs * 2);
    restartTimer = setTimeout(() => {
      restartTimer = undefined;
      ensureChild();
    }, delay);
    restartTimer.unref?.();
  }

  function ensureChild() {
    if (!running || child || restartTimer) {
      return;
    }
    const exePath = findExecutable();
    if (!exePath) {
      if (!loggedMissing) {
        loggedMissing = true;
        logStartup("argus-not-found");
      }
      // It may get installed later; look again after the backoff.
      scheduleRestart();
      return;
    }
    loggedMissing = false;

    let spawned: ChildLike;
    try {
      spawned = spawn(exePath, ["--mcp"], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    } catch (error) {
      logFailureOnce("spawn-failed", errorMessage(error));
      scheduleRestart();
      return;
    }

    child = spawned;
    lineReader = readline.createInterface({ input: spawned.stdout, crlfDelay: Infinity });
    lineReader.on("line", handleLine);
    spawned.stdin.on("error", (error) => logFailureOnce("stdin-error", errorMessage(error)));
    const onGone = (details: unknown) => {
      if (child !== spawned) {
        return;
      }
      logFailureOnce("exited", details);
      killChild();
      scheduleRestart();
    };
    spawned.on("error", (error) => onGone(errorMessage(error)));
    spawned.on("exit", (code, signal) => onGone({ code, signal }));
    logStartup("argus-started", { exePath });

    initialized = request("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "dynamic-island-for-windows", version: "1" }
    }).then((result) => {
      if (child !== spawned) {
        return false;
      }
      if (!result) {
        // No answer: restart rather than keep a child that does not speak MCP.
        killChild();
        scheduleRestart();
        return false;
      }
      send({ method: "notifications/initialized" });
      return true;
    });
  }

  async function readOverview() {
    if (!running) {
      return undefined;
    }
    ensureChild();
    const ready = initialized;
    if (!ready || !(await ready)) {
      return undefined;
    }
    const result = await request("tools/call", { name: "get_overview", arguments: {} });
    const readings = result === undefined ? undefined : normalizeArgusOverview(parseToolResult(result));
    if (!readings) {
      if (result !== undefined) {
        logFailureOnce("no-readings");
      }
      return undefined;
    }
    restartDelayMs = minRestartDelayMs;
    if (lastFailure) {
      logStartup("argus-recovered", { after: lastFailure });
      lastFailure = "";
    }
    return readings;
  }

  return {
    start() {
      if (running) {
        return;
      }
      running = true;
      restartDelayMs = minRestartDelayMs;
      ensureChild();
    },
    stop() {
      running = false;
      if (restartTimer) {
        clearTimeout(restartTimer);
        restartTimer = undefined;
      }
      killChild();
    },
    readOverview
  };
}
