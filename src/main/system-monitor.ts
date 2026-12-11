import os from "node:os";
import type { SystemDisk, SystemSnapshot, SystemState } from "../shared/contracts";
import type { LogStartup } from "./logger";
import { asRecord, errorMessage } from "./util";

// island-helper's GPU and disk readings (createSidecarSystemProbe).
export interface SystemProbe {
  start(): void;
  stop(): void;
  getGpuPercent(): number;
  getDiskItems(): unknown;
}

interface CpuSample {
  idle: number;
  total: number;
}

const SYSTEM_MONITOR_INTERVAL_MS = 1000;

// GPU and fixed-disk metrics come from island-helper (createSidecarSystemProbe);
// without it they read as 0 / none. CPU, memory and uptime come from Node's os.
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
}

function createSystemMonitor(options: SystemMonitorOptions = {}) {
  const logStartup = options.logStartup ?? (() => {});
  const emitSnapshot = options.emitSnapshot ?? (() => {});
  const probe = options.probe || UNAVAILABLE_PROBE;
  let timer: NodeJS.Timeout | undefined;
  let previousCpuSample = readCpuSample();
  const coreCount = os.cpus().length;
  let pollInFlight = false;
  let lastPayload = "";

  function poll() {
    if (pollInFlight) {
      return;
    }

    pollInFlight = true;

    try {
      const nextCpuSample = readCpuSample();
      const cpuPercent = calculateCpuUsage(previousCpuSample, nextCpuSample);
      previousCpuSample = nextCpuSample;

      const totalMemory = os.totalmem();
      const freeMemory = os.freemem();
      const usedMemory = Math.max(0, totalMemory - freeMemory);
      const memoryPercent = totalMemory > 0 ? Math.round((usedMemory / totalMemory) * 100) : 0;

      const diskItems = normalizeDiskItems(probe.getDiskItems());
      const gpuPercent = Math.max(0, Math.min(100, Math.round(Number(probe.getGpuPercent()) || 0)));

      const primaryDisk = diskItems[0];
      const diskPercent = primaryDisk?.usedPercent || 0;
      const pressure = Math.max(cpuPercent, memoryPercent, gpuPercent, diskPercent);
      const snapshot: SystemSnapshot = {
        available: true,
        cpuPercent,
        memoryPercent,
        gpuPercent,
        memoryUsedGb: bytesToGb(usedMemory),
        memoryTotalGb: bytesToGb(totalMemory),
        diskPercent,
        disks: diskItems,
        uptimeSeconds: Math.max(0, Math.round(os.uptime())),
        coreCount,
        state: getStateFromPressure(pressure),
        updatedAt: Date.now()
      };
      const payload = JSON.stringify({ ...snapshot, updatedAt: 0 });

      if (payload !== lastPayload) {
        lastPayload = payload;
        emitSnapshot(snapshot);
      }
    } catch (error) {
      logStartup("system-monitor-error", errorMessage(error));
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
      pollInFlight = false;
    }
  }

  function start() {
    if (timer) {
      return;
    }

    probe.start();
    poll();
    timer = setInterval(poll, SYSTEM_MONITOR_INTERVAL_MS);
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }

    probe.stop();
  }

  return {
    start,
    stop,
    poll
  };
}

export {
  createSystemMonitor
};
