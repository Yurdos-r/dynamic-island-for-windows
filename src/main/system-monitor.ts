import os from "node:os";
import type { SystemDisk, SystemSnapshot, SystemState } from "../shared/contracts";
import type { ArgusReadings, ArgusSource } from "./argus";
import type { LogStartup } from "./logger";
import { asRecord, errorMessage } from "./util";

// island-helper's GPU and disk readings (createSidecarSystemProbe).
export interface SystemProbe {
  start(): void;
  stop(): void;
  /** Undefined until a reading arrives after the GPU topic (re)starts. */
  getGpuPercent(): number | undefined;
  getDiskItems(): unknown;
  /** Pause the GPU reading while another source (Argus) supplies it. */
  setGpuNeeded?(needed: boolean): void;
}

interface CpuSample {
  idle: number;
  total: number;
}

const SYSTEM_MONITOR_INTERVAL_MS = 1000;

// GPU and fixed-disk metrics come from island-helper (createSidecarSystemProbe);
// without it they read as 0 / none. CPU, memory and uptime come from Node's os.
// With the Argus source on, CPU, memory and GPU come from Argus whenever it
// answers; disks and uptime always come from here, since Argus has no
// per-volume free space.
const UNAVAILABLE_PROBE: SystemProbe = Object.freeze({
  start() {},
  stop() {},
  getGpuPercent: () => 0,
  getDiskItems: () => []
});

function readCpuSample(): CpuSample[] {
  return os.cpus().map((cpu) => {
    const idle = cpu.times.idle;
    const total = Object.values(cpu.times).reduce((sum, value) => sum + value, 0);
    return { idle, total };
  });
}

function calculateCpuUsage(previousSample: CpuSample[] | undefined, nextSample: CpuSample[]) {
  if (!Array.isArray(previousSample) || !previousSample.length) {
    return 0;
  }

  const usages = nextSample
    .map((nextCpu, index) => {
      const previousCpu = previousSample[index];
      if (!previousCpu) {
        return 0;
      }

      const idleDelta = nextCpu.idle - previousCpu.idle;
      const totalDelta = nextCpu.total - previousCpu.total;
      return totalDelta > 0 ? 1 - idleDelta / totalDelta : 0;
    })
    .filter((value) => Number.isFinite(value));

  if (!usages.length) {
    return 0;
  }

  return Math.max(0, Math.min(100, Math.round((usages.reduce((sum, value) => sum + value, 0) / usages.length) * 100)));
}

function bytesToGb(bytes: unknown) {
  return Math.round((Math.max(0, Number(bytes) || 0) / 1024 ** 3) * 10) / 10;
}

function normalizeDiskItems(rawItems: unknown): SystemDisk[] {
  const items: unknown[] = Array.isArray(rawItems) ? rawItems : rawItems ? [rawItems] : [];

  return items
    .map((value) => {
      const item = asRecord(value);
      const size = Number(item.size || 0);
      const free = Number(item.free || 0);
      const used = Math.max(0, size - free);
      const usedPercent = size > 0 ? Math.round((used / size) * 100) : 0;

      return {
        name: String(item.name || "").trim(),
        label: String(item.label || "").trim(),
        sizeGb: bytesToGb(size),
        freeGb: bytesToGb(free),
        usedPercent: Math.max(0, Math.min(100, usedPercent))
      };
    })
    .filter((item) => item.name && item.sizeGb > 0)
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 4);
}

function getStateFromPressure(value: number): SystemState {
  if (value >= 90) {
    return "critical";
  }

  if (value >= 75) {
    return "warn";
  }

  return "ok";
}

interface SystemMonitorOptions {
  logStartup?: LogStartup;
  emitSnapshot?: (snapshot: SystemSnapshot) => void;
  probe?: SystemProbe;
  argus?: ArgusSource;
}

function createSystemMonitor(options: SystemMonitorOptions = {}) {
  const logStartup = options.logStartup ?? (() => {});
  const emitSnapshot = options.emitSnapshot ?? (() => {});
  const probe = options.probe || UNAVAILABLE_PROBE;
  const argus = options.argus;
  let timer: NodeJS.Timeout | undefined;
  let previousCpuSample = readCpuSample();
  const coreCount = os.cpus().length;
  let pollInFlight = false;
  let lastPayload = "";
  let argusEnabled = false;
  // Bumped by stop(), so a poll still waiting on Argus does not emit afterwards.
  let generation = 0;
  let lastGpuPercent = 0;
  let gpuNeeded = true;

  function setGpuNeeded(needed: boolean) {
    if (needed !== gpuNeeded) {
      gpuNeeded = needed;
      probe.setGpuNeeded?.(needed);
    }
  }

  function buildSnapshot(readings: ArgusReadings | undefined): SystemSnapshot {
    const nextCpuSample = readCpuSample();
    const builtinCpuPercent = calculateCpuUsage(previousCpuSample, nextCpuSample);
    previousCpuSample = nextCpuSample;

    const totalMemory = os.totalmem();
    const usedMemory = Math.max(0, totalMemory - os.freemem());
    const diskItems = normalizeDiskItems(probe.getDiskItems());
    const primaryDisk = diskItems[0];
    const diskPercent = primaryDisk?.usedPercent || 0;

    // Argus supplies the GPU reading while it answers; the helper's resumes on
    // a miss, and until its first reading the last known value stands in.
    const gpuPercent =
      readings?.gpuPercent ?? Math.max(0, Math.min(100, Math.round(Number(probe.getGpuPercent() ?? lastGpuPercent) || 0)));
    lastGpuPercent = gpuPercent;

    const cpuPercent = readings?.cpuPercent ?? builtinCpuPercent;
    const memoryPercent = readings?.memoryPercent ?? (totalMemory > 0 ? Math.round((usedMemory / totalMemory) * 100) : 0);
    const pressure = Math.max(cpuPercent, memoryPercent, gpuPercent, diskPercent);
    const snapshot: SystemSnapshot = {
      available: true,
      cpuPercent,
      memoryPercent,
      gpuPercent,
      memoryUsedGb: readings?.memoryUsedGb ?? bytesToGb(usedMemory),
      memoryTotalGb: readings?.memoryTotalGb ?? bytesToGb(totalMemory),
      diskPercent,
      disks: diskItems,
      uptimeSeconds: Math.max(0, Math.round(os.uptime())),
      coreCount,
      state: getStateFromPressure(pressure),
      updatedAt: Date.now(),
      source: readings ? "argus" : "builtin"
    };
    if (readings?.cpuCelsius !== undefined) snapshot.cpuCelsius = readings.cpuCelsius;
    if (readings?.cpuWatts !== undefined) snapshot.cpuWatts = readings.cpuWatts;
    if (readings?.gpuCelsius !== undefined) snapshot.gpuCelsius = readings.gpuCelsius;
    return snapshot;
  }

  async function poll() {
    if (pollInFlight) {
      return;
    }

    pollInFlight = true;
    const pollGeneration = generation;

    try {
      const readings = argusEnabled && argus ? await argus.readOverview() : undefined;
      if (pollGeneration !== generation) {
        return;
      }
      setGpuNeeded(readings?.gpuPercent === undefined);

      const snapshot = buildSnapshot(readings);
      const payload = JSON.stringify({ ...snapshot, updatedAt: 0 });

      if (payload !== lastPayload) {
        lastPayload = payload;
        emitSnapshot(snapshot);
      }
    } catch (error) {
      logStartup("system-monitor-error", errorMessage(error));
      lastPayload = "";
      emitSnapshot({
        available: false,
        cpuPercent: 0,
        memoryPercent: 0,
        gpuPercent: 0,
        memoryUsedGb: 0,
        memoryTotalGb: 0,
        diskPercent: 0,
        disks: [],
        uptimeSeconds: 0,
        coreCount,
        state: "unknown",
        updatedAt: Date.now()
      });
    } finally {
      // A poll that outlived stop() must not clear a newer poll's flag.
      if (pollGeneration === generation) {
        pollInFlight = false;
      }
    }
  }

  function start() {
    if (timer) {
      return;
    }

    probe.start();
    gpuNeeded = true;
    if (argusEnabled) {
      argus?.start();
    }
    void poll();
    timer = setInterval(() => void poll(), SYSTEM_MONITOR_INTERVAL_MS);
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }

    generation += 1;
    pollInFlight = false;
    argus?.stop();
    probe.stop();
  }

  // Switch between the built-in readings and Argus; takes effect on the next poll.
  function setArgusEnabled(enabled: boolean) {
    if (enabled === argusEnabled || !argus) {
      return;
    }
    argusEnabled = enabled;
    logStartup("system-source", { source: enabled ? "argus" : "builtin" });
    if (!timer) {
      return;
    }
    if (enabled) {
      argus.start();
    } else {
      argus.stop();
      setGpuNeeded(true);
    }
  }

  return {
    start,
    stop,
    poll,
    setArgusEnabled
  };
}

export {
  createSystemMonitor
};
