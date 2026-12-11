// Dev diagnostics: counts child processes the app starts, so short-lived
// helper processes (which never show up in a sampling profiler) can be
// measured. Enabled only with ISLAND_COUNT_SPAWNS=1. It must be installed
// before the rest of the main process loads, so main.ts calls install()
// before requiring it.
// The default import is the module object itself, so patching it reaches
// every caller (a namespace import would be a frozen copy).
import childProcess from "node:child_process";
import path from "node:path";

const PATCHED_METHODS = ["spawn", "execFile", "exec"] as const;
type PatchedMethod = (typeof PATCHED_METHODS)[number];
// The patched functions only forward their arguments, whatever the overload.
type AnyFunction = (this: unknown, ...args: unknown[]) => unknown;
const patchable = childProcess as unknown as Record<PatchedMethod, AnyFunction>;
const DEFAULT_REPORT_INTERVAL_MS = 60_000;

const counts = new Map<string, number>();
const originals = new Map<PatchedMethod, AnyFunction>();
let installed = false;
let reportTimer: NodeJS.Timeout | undefined;

function getFirstCommandToken(command: unknown) {
  const text = String(command || "").trim();
  if (text.startsWith('"')) {
    const closingQuote = text.indexOf('"', 1);
    return closingQuote > 0 ? text.slice(1, closingQuote) : text.slice(1);
  }

  return text.split(/\s+/)[0];
}

function getCommandName(method: string, file: unknown) {
  const raw = method === "exec" ? getFirstCommandToken(file) : String(file || "");
  return path.basename(raw.replace(/^"|"$/g, "")).toLowerCase() || "unknown";
}

function recordSpawn(method: string, file: unknown) {
  const name = getCommandName(method, file);
  counts.set(name, (counts.get(name) || 0) + 1);
}

function install(env = process.env) {
  if (installed || env.ISLAND_COUNT_SPAWNS !== "1") {
    return false;
  }

  for (const method of PATCHED_METHODS) {
    const original = patchable[method];
    originals.set(method, original);
    patchable[method] = function countedChildProcess(this: unknown, file: unknown, ...args: unknown[]) {
      recordSpawn(method, file);
      return original.call(this, file, ...args);
    };
  }

  installed = true;
  return true;
}

function isInstalled() {
  return installed;
}

function uninstall() {
  for (const [method, original] of originals) {
    patchable[method] = original;
  }
  originals.clear();
  installed = false;
  stopReporting();
  counts.clear();
}

function takeCounts() {
  const byCommand = Object.fromEntries([...counts.entries()].sort((a, b) => b[1] - a[1]));
  const total = [...counts.values()].reduce((sum, value) => sum + value, 0);
  counts.clear();
  return { total, byCommand };
}

function startReporting(log: (message: string, details?: unknown) => void, intervalMs = DEFAULT_REPORT_INTERVAL_MS) {
  if (!installed || reportTimer || typeof log !== "function") {
    return false;
  }

  const startedAt = Date.now();
  let windowStartedAt = startedAt;
  reportTimer = setInterval(() => {
    const now = Date.now();
    log("spawn-count", {
      windowMs: now - windowStartedAt,
      uptimeMs: now - startedAt,
      ...takeCounts()
    });
    windowStartedAt = now;
  }, intervalMs);
  reportTimer.unref?.();
  return true;
}

function stopReporting() {
  if (reportTimer) {
    clearInterval(reportTimer);
    reportTimer = undefined;
  }
}

export {
  getCommandName,
  install,
  isInstalled,
  startReporting,
  stopReporting,
  takeCounts,
  uninstall
};
