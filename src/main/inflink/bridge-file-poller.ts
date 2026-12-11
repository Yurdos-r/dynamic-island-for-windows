import fs from "node:fs";

import {
  FILE_BRIDGE_VERSION,
  FILE_COMMAND_NAME,
  FILE_RESULT_NAME,
  FILE_RESULT_POLL_INTERVAL_MS,
  FILE_SNAPSHOT_NAME
} from "./bridge-contract";
import { createPublicCommand, normalizeBridgeSnapshot, normalizeFavoriteState } from "./bridge-normalizer";
import { ensureFileBridgeDirs, getFileBridgePath, readJsonFile, writeJsonFileToDirs } from "./file-bridge";
import { payloadHasValidBridgeToken } from "./bridge-token";

import type { MediaControlResult } from "../../shared/contracts";
import type { LogStartup } from "../logger";
import type { BridgeRuntime, PendingBridgeCommand } from "./bridge-runtime";
import { asRecord, errorMessage as getErrorMessage, type LooseRecord } from "../util";

interface PayloadEntry {
  dirPath: string;
  filePath: string;
  stats: fs.Stats;
  payload?: unknown;
}

interface BridgeFilePollerOptions {
  runtime: BridgeRuntime;
  logStartup?: LogStartup;
  bridgeDirs?: string[];
  bridgeToken?: string;
}

function createBridgeFilePoller(options: BridgeFilePollerOptions) {
  const runtime = options.runtime;
  const logStartup = options.logStartup ?? (() => {});
  const bridgeDirs = Array.isArray(options.bridgeDirs) ? options.bridgeDirs : [];
  const bridgeToken = typeof options.bridgeToken === "string" ? options.bridgeToken : "";
  const ignoredPayloadLogKeys = new Set<string>();

  if (!runtime) {
    throw new Error("runtime is required to create bridge file poller.");
  }

  const bridgeState = runtime.state;

  function ensureBridgeDir() {
    try {
      ensureFileBridgeDirs(bridgeDirs);
    } catch (error) {
      logStartup("inflink-file-bridge-error", {
        action: "mkdir",
        error: getErrorMessage(error)
      });
    }
  }

  function readFreshPayloads(fileName: string, maxAgeMs: number): Array<PayloadEntry & { payload: LooseRecord }> {
    return bridgeDirs
      .map((dirPath): PayloadEntry | undefined => {
        const filePath = getFileBridgePath(dirPath, fileName);
        try {
          const stats = fs.statSync(filePath);
          return { dirPath, filePath, stats };
        } catch {
          return undefined;
        }
      })
      .filter((entry): entry is PayloadEntry => Boolean(entry))
      .filter((entry) => Date.now() - entry.stats.mtimeMs <= maxAgeMs)
      .sort((a, b) => b.stats.mtimeMs - a.stats.mtimeMs)
      .map((entry) => ({
        ...entry,
        payload: readJsonFile(entry.filePath)
      }))
      .filter((entry): entry is PayloadEntry & { payload: LooseRecord } => {
        if (!entry.payload) {
          logIgnoredPayload(entry, fileName, "invalid-json");
          return false;
        }

        if (!payloadHasValidBridgeToken(entry.payload, bridgeToken)) {
          logIgnoredPayload(entry, fileName, "invalid-bridge-token");
          return false;
        }

        return true;
      });
  }

  function logIgnoredPayload(entry: PayloadEntry, fileName: string, reason: string) {
    const payload = asRecord(entry.payload);
    const snapshot = asRecord(payload.snapshot);
    const logKey = `${entry.filePath}|${Math.round(entry.stats.mtimeMs)}|${reason}`;
    if (ignoredPayloadLogKeys.has(logKey)) {
      return;
    }

    ignoredPayloadLogKeys.add(logKey);
    logStartup("inflink-file-bridge-ignored", {
      fileName,
      dirPath: entry.dirPath,
      reason,
      bridge: typeof payload.bridge === "string" ? payload.bridge : "",
      version: payload.version || "",
      bridgeVersion: typeof snapshot.bridgeVersion === "string" ? snapshot.bridgeVersion : ""
    });
  }

  function readFileSnapshot(maxAgeMs: number) {
    const entry = readFreshPayloads(FILE_SNAPSHOT_NAME, maxAgeMs)[0];
    if (!entry) {
      return undefined;
    }

    const { payload, stats } = entry;
    const snapshot = normalizeBridgeSnapshot(payload.snapshot || payload);
    snapshot.updatedAt = Number(payload.updatedAt) || stats.mtimeMs;
    runtime.setLastSnapshot(snapshot, "file");
    return snapshot;
  }

  function pollFileResult() {
    // The command was answered (here or over HTTP) or timed out: stop polling
    // until the next command restarts it.
    if (!bridgeState.pendingCommand) {
      stopResultPolling();
      return;
    }

    const found = bridgeDirs
      .map((dirPath) => readJsonFile(getFileBridgePath(dirPath, FILE_RESULT_NAME)))
      .find((candidate) => candidate && payloadHasValidBridgeToken(candidate, bridgeToken));
    const payload = asRecord(found);
    if (!found || String(payload.id || "") !== bridgeState.pendingCommand.id) {
      return;
    }

    const result: MediaControlResult = {
      ok: payload.ok === true,
      available: true,
      active: true,
      action: String(payload.type || bridgeState.pendingCommand.type || "unknown"),
      transport: "inflink-file-bridge",
      id: bridgeState.pendingCommand.id,
      error: typeof payload.error === "string" ? payload.error : "",
      favorited: normalizeFavoriteState(payload)
    };

    bridgeState.lastResult = {
      ...result,
      receivedAt: Date.now()
    };
    runtime.clearPendingCommand(result);
  }

  function startResultPolling() {
    if (!bridgeState.fileResultTimer) {
      bridgeState.fileResultTimer = setInterval(pollFileResult, FILE_RESULT_POLL_INTERVAL_MS);
    }
  }

  function stopResultPolling() {
    if (bridgeState.fileResultTimer) {
      clearInterval(bridgeState.fileResultTimer);
      bridgeState.fileResultTimer = undefined;
    }
  }

  function writeCommand(command: PendingBridgeCommand) {
    try {
      writeJsonFileToDirs(bridgeDirs, FILE_COMMAND_NAME, {
        bridge: "dynamic-island-inflink",
        version: FILE_BRIDGE_VERSION,
        bridgeToken,
        command: createPublicCommand(command),
        updatedAt: Date.now()
      });
    } catch (error) {
      logStartup("inflink-file-bridge-error", {
        action: "write-command",
        id: command.id,
        type: command.type,
        error: getErrorMessage(error)
      });
    }
  }

  return {
    ensureBridgeDir,
    readFileSnapshot,
    startResultPolling,
    stopResultPolling,
    writeCommand
  };
}

export {
  createBridgeFilePoller
};
