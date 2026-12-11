import { COMMAND_TIMEOUT_MS } from "./bridge-contract";
import { normalizeSeconds } from "./bridge-normalizer";

import type { MediaControlResult } from "../../shared/contracts";
import type { LogStartup } from "../logger";
import type { BridgeRuntime, PendingBridgeCommand } from "./bridge-runtime";

// Who the command is for, echoed to the plugin so it can ignore stale ones.
export interface CommandTarget {
  source?: string;
  sourceApp?: string;
  title?: string;
  artist?: string;
}

interface BridgeCommandDispatcherOptions {
  runtime: BridgeRuntime;
  startBridge?: () => Promise<boolean>;
  writeCommand?: (command: PendingBridgeCommand) => void;
  logStartup?: LogStartup;
}

function createBridgeCommandDispatcher(options: BridgeCommandDispatcherOptions) {
  const runtime = options.runtime;
  const startBridge = options.startBridge ?? (async () => false);
  const writeCommand = options.writeCommand ?? (() => {});
  const logStartup = options.logStartup ?? (() => {});

  if (!runtime) {
    throw new Error("runtime is required to create bridge command dispatcher.");
  }

  const bridgeState = runtime.state;

  async function sendCommand(type: string, payload: { positionSeconds?: number } = {}, snapshot: CommandTarget = {}): Promise<MediaControlResult> {
    const isStarted = await startBridge();
    if (!isStarted) {
      return {
        ok: false,
        available: false,
        action: type,
        transport: "inflink-bridge",
        error: "Bridge server is not available."
      };
    }

    runtime.clearPendingCommand({
      ok: false,
      available: true,
      active: true,
      action: type,
      transport: "inflink-bridge",
      error: "Superseded by a newer command."
    });

    const id = runtime.allocateCommandId();

    return new Promise<MediaControlResult>((resolve) => {
      const command: PendingBridgeCommand = {
        id,
        type,
        positionSeconds: normalizeSeconds(payload.positionSeconds),
        positionMs: normalizeSeconds(payload.positionSeconds) * 1000,
        createdAt: Date.now(),
        source: snapshot.source || "",
        sourceApp: snapshot.sourceApp || "",
        title: snapshot.title || "",
        artist: snapshot.artist || "",
        resolve,
        timeout: setTimeout(() => {
          if (bridgeState.pendingCommand?.id !== id) {
            return;
          }

          bridgeState.pendingCommand = undefined;
          resolve({
            ok: false,
            available: true,
            active: true,
            action: type,
            transport: "inflink-bridge",
            id,
            error: "InfLink bridge did not acknowledge the command."
          });
        }, COMMAND_TIMEOUT_MS)
      };
      runtime.setPendingCommand(command);

      logStartup("inflink-bridge-command", {
        id,
        type,
        positionSeconds: command.positionSeconds,
        source: command.source,
        sourceApp: command.sourceApp
      });

      writeCommand(command);
    });
  }

  function seek(positionSeconds: number, snapshot: CommandTarget = {}) {
    return sendCommand("seek", { positionSeconds }, snapshot);
  }

  function control(action: string, snapshot: CommandTarget = {}) {
    return sendCommand(action, {}, snapshot);
  }

  return {
    control,
    seek,
    sendCommand
  };
}

export {
  createBridgeCommandDispatcher
};
