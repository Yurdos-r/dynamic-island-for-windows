import http from "node:http";
import path from "node:path";
import {
  BRIDGE_HOST,
  BRIDGE_PATH,
  BRIDGE_PORT,
  SNAPSHOT_MAX_AGE_MS,
  TOKEN_FILE_NAME
} from "./inflink/bridge-contract";
import { createBridgeCommandDispatcher } from "./inflink/bridge-command-dispatcher";
import { createBridgeFilePoller } from "./inflink/bridge-file-poller";
import { createBridgeHttpRouter } from "./inflink/bridge-http-router";
import { resolveBetterNcmBridgeDir, resolveFileBridgeDirs } from "./inflink/bridge-paths";
import { createBridgeRuntime } from "./inflink/bridge-runtime";
import { createBridgeTokenStore } from "./inflink/bridge-token";
import { restrictDirectoryToCurrentUser } from "./inflink/file-bridge";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { LogStartup } from "./logger";
import type { BridgePathOptions } from "./inflink/bridge-paths";
import type { BridgeSnapshot } from "./inflink/bridge-normalizer";
import type { CommandTarget } from "./inflink/bridge-command-dispatcher";
import { errorMessage } from "./util";

interface InflinkBridgeOptions extends BridgePathOptions {
  logStartup?: LogStartup;
  onSnapshot?: (snapshot: BridgeSnapshot) => void;
  host?: string;
  port?: number;
  bridgeToken?: string;
  restrictDirectory?: (dirPath: string) => Promise<{ ok: boolean; skipped?: boolean; error?: string }>;
}

type InactiveBridgeSnapshot = { available: boolean; active: false; source?: string; sourceApp?: string };

function createInflinkBridge(options: InflinkBridgeOptions = {}) {
  const logStartup = options.logStartup ?? (() => {});
  const onSnapshot = options.onSnapshot ?? (() => {});
  const host = options.host || BRIDGE_HOST;
  const port = Number.isFinite(options.port) ? Number(options.port) : BRIDGE_PORT;
  const bridgeDirs = resolveFileBridgeDirs(options);
  // Only the shared BetterNCM directory needs its permissions tightened; the
  // primary directory lives in the per-user app data folder.
  const restrictedDirs = Array.isArray(options.fileBridgeDirs)
    ? []
    : [resolveBetterNcmBridgeDir(options)].filter((dir): dir is string => Boolean(dir));
  const restrictDirectory = options.restrictDirectory || restrictDirectoryToCurrentUser;
  let dirsPrepared: Promise<unknown> | undefined;
  const tokenStore = options.bridgeToken
    ? {
        token: options.bridgeToken,
        tokenPaths: bridgeDirs.map((dirPath) => path.join(dirPath, TOKEN_FILE_NAME)),
        writeTokenFiles: () => {}
      }
    : createBridgeTokenStore({
        tokenPaths: bridgeDirs.map((dirPath) => path.join(dirPath, TOKEN_FILE_NAME)),
        logStartup
      });
  const bridgeToken = tokenStore.token;
  const runtime = createBridgeRuntime({ logStartup, onSnapshot });
  const bridgeState = runtime.state;
  const filePoller = createBridgeFilePoller({
    runtime,
    logStartup,
    bridgeDirs,
    bridgeToken
  });
  const commandDispatcher = createBridgeCommandDispatcher({
    runtime,
    startBridge: start,
    writeCommand: (command) => {
      filePoller.writeCommand(command);
      // Poll for the file-bridge result only while a command is pending.
      filePoller.startResultPolling();
    },
    logStartup
  });
  const httpRouter = createBridgeHttpRouter({
    runtime,
    host,
    port,
    bridgeToken,
    fileBridgeDirs: bridgeDirs,
    getSnapshot
  });

  function readFileSnapshot(maxAgeMs: number) {
    return filePoller.readFileSnapshot(maxAgeMs);
  }

  function getSnapshot(maxAgeMs = SNAPSHOT_MAX_AGE_MS): BridgeSnapshot | InactiveBridgeSnapshot {
    // Called on every media poll. While the plugin is reachable over HTTP its
    // pushed snapshot is current, so skip reading and parsing snapshot.json
    // (which carries the lyrics) from disk.
    if (bridgeState.lastSnapshot && Date.now() - bridgeState.lastHttpSnapshotAt <= maxAgeMs) {
      return {
        ...bridgeState.lastSnapshot,
        updatedAt: Date.now()
      };
    }

    const fileSnapshot = readFileSnapshot(maxAgeMs);
    if (fileSnapshot) {
      return {
        ...fileSnapshot,
        updatedAt: Date.now()
      };
    }

    if (!bridgeState.lastSnapshot) {
      return { available: false, active: false };
    }

    if (Date.now() - bridgeState.lastSnapshot.updatedAt > maxAgeMs) {
      return { available: true, active: false, source: "inflink-bridge", sourceApp: "cloudmusic.exe" };
    }

    return {
      ...bridgeState.lastSnapshot,
      updatedAt: Date.now()
    };
  }

  function handleRequest(request: IncomingMessage, response: ServerResponse) {
    httpRouter.handleRequest(request, response);
  }

  // Once per run: create the bridge directories and lock down the shared
  // BetterNCM one before the token is written into it.
  function prepareBridgeDirs() {
    if (!dirsPrepared) {
      filePoller.ensureBridgeDir();
      dirsPrepared = Promise.all(
        restrictedDirs.map(async (dirPath) => {
          const result = await restrictDirectory(dirPath);
          if (!result.ok && !result.skipped) {
            logStartup("inflink-bridge-acl-error", { dirPath, error: result.error });
          }
        })
      );
    }
    return dirsPrepared;
  }

  async function start(): Promise<boolean> {
    await prepareBridgeDirs();
    // Rewritten on every start so a deleted token file heals itself.
    tokenStore.writeTokenFiles();
    return startServer();
  }

  function startServer(): Promise<boolean> {
    if (bridgeState.server) {
      return Promise.resolve(true);
    }

    if (bridgeState.startPromise) {
      return bridgeState.startPromise;
    }

    bridgeState.startPromise = new Promise<boolean>((resolve) => {
      const nextServer = http.createServer(handleRequest);

      nextServer.on("error", (error) => {
        logStartup("inflink-bridge-error", {
          port,
          error: errorMessage(error)
        });
        bridgeState.server = undefined;
        bridgeState.startPromise = undefined;
        resolve(false);
      });

      nextServer.listen(port, host, () => {
        bridgeState.server = nextServer;
        bridgeState.startPromise = undefined;
        logStartup("inflink-bridge-ready", {
          host,
          port,
          fileBridgeDirs: bridgeDirs,
          tokenFiles: tokenStore.tokenPaths
        });
        resolve(true);
      });
    });

    return bridgeState.startPromise;
  }

  function stop() {
    runtime.clearPendingCommand({
      ok: false,
      available: false,
      action: "unknown",
      transport: "inflink-bridge",
      error: "Bridge stopped."
    });

    filePoller.stopResultPolling();

    if (!bridgeState.server) {
      return;
    }

    bridgeState.server.close();
    // Long-polling plugin requests would otherwise keep the server open.
    bridgeState.server.closeAllConnections?.();
    bridgeState.server = undefined;
  }

  function seek(positionSeconds: number, snapshot: CommandTarget = {}) {
    return commandDispatcher.seek(positionSeconds, snapshot);
  }

  function control(action: string, snapshot: CommandTarget = {}) {
    return commandDispatcher.control(action, snapshot);
  }

  return {
    start,
    stop,
    seek,
    control,
    getSnapshot,
    // When the plugin last reached us over HTTP (heartbeats included), for
    // re-checking the media snapshot when that one expires.
    getLastSnapshotAt: () => bridgeState.lastHttpSnapshotAt || 0,
    // Where the plugin writes snapshot.json when HTTP fails, for fs.watch.
    getFileBridgeDirs: () => [...bridgeDirs],
    get port() {
      return port;
    }
  };
}

export type InflinkBridge = ReturnType<typeof createInflinkBridge>;

export {
  BRIDGE_HOST,
  BRIDGE_PORT,
  BRIDGE_PATH,
  createInflinkBridge
};
