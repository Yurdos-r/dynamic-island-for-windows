// Dev diagnostics: counts child processes the app starts, so short-lived
// helper processes (which never show up in a sampling profiler) can be
// measured. Enabled only with ISLAND_COUNT_SPAWNS=1. It must be installed
// before any module destructures `child_process`, so main.js calls install()
// before requiring the rest of the main process.
const childProcess = require("node:child_process");
const path = require("node:path");

const PATCHED_METHODS = ["spawn", "execFile", "exec"];
const DEFAULT_REPORT_INTERVAL_MS = 60_000;

const counts = new Map();
const originals = new Map();
let installed = false;
let reportTimer;

function getFirstCommandToken(command) {
  const text = String(command || "").trim();
  if (text.startsWith('"')) {
    const closingQuote = text.indexOf('"', 1);
    return closingQuote > 0 ? text.slice(1, closingQuote) : text.slice(1);
  }

  return text.split(/\s+/)[0];
}

function getCommandName(method, file) {
  const raw = method === "exec" ? getFirstCommandToken(file) : String(file || "");
  return path.basename(raw.replace(/^"|"$/g, "")).toLowerCase() || "unknown";
}

function recordSpawn(method, file) {
  const name = getCommandName(method, file);
  counts.set(name, (counts.get(name) || 0) + 1);
}

function install(env = process.env) {
  if (installed || env.ISLAND_COUNT_SPAWNS !== "1") {
    return false;
  }

  for (const method of PATCHED_METHODS) {
    const original = childProcess[method];
    originals.set(method, original);
    childProcess[method] = function countedChildProcess(file, ...args) {
      recordSpawn(method, file);
      return original.call(this, file, ...args);
    };
  }

  installed = true;
  return true;
}

function uninstall() {
  for (const [method, original] of originals) {
    childProcess[method] = original;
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

function startReporting(log, intervalMs = DEFAULT_REPORT_INTERVAL_MS) {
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

module.exports = {
  getCommandName,
  install,
  isInstalled: () => installed,
  startReporting,
  stopReporting,
  takeCounts,
  uninstall
};
