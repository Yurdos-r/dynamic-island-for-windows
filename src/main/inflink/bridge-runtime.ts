import type { Server } from "node:http";
import type { MediaControlResult } from "../../shared/contracts";
import type { LogStartup } from "../logger";
import type { BridgeSnapshot } from "./bridge-normalizer";

// A command waiting for the plugin to pick it up and answer.
export interface PendingBridgeCommand {
  id: string;
  type: string;
  positionSeconds: number;
  positionMs: number;
  createdAt: number;
  source: string;
  sourceApp: string;
  title: string;
  artist: string;
  resolve: (result: MediaControlResult) => void;
  timeout: NodeJS.Timeout;
}

export type BridgeTransport = "http" | "file";

export interface BridgeState {
  server: Server | undefined;
  startPromise: Promise<boolean> | undefined;
  pendingCommand: PendingBridgeCommand | undefined;
  lastResult: (MediaControlResult & { receivedAt: number }) | undefined;
  lastSnapshot: BridgeSnapshot | undefined;
  lastHttpSnapshotAt: number;
  lastSnapshotLogKeysByTransport: Record<string, string>;
  lastSnapshotPushKey: string;
  fileResultTimer: NodeJS.Timeout | undefined;
  nextCommandId: number;
}

interface BridgeRuntimeOptions {
  logStartup?: LogStartup;
  onSnapshot?: (snapshot: BridgeSnapshot) => void;
}

function createBridgeRuntime(options: BridgeRuntimeOptions = {}) {
  const logStartup = options.logStartup ?? (() => {});
  const onSnapshot = options.onSnapshot ?? (() => {});

  const state: BridgeState = {
    server: undefined,
    startPromise: undefined,
    pendingCommand: undefined,
    lastResult: undefined,
    lastSnapshot: undefined,
    lastHttpSnapshotAt: 0,
    lastSnapshotLogKeysByTransport: {},
    lastSnapshotPushKey: "",
    fileResultTimer: undefined,
    nextCommandId: 1
  };

  function createLyricsKey(snapshot: BridgeSnapshot | undefined) {
    const lyrics = Array.isArray(snapshot?.lyrics) ? snapshot.lyrics : [];
    const firstLine = lyrics[0];
    const lastLine = lyrics[lyrics.length - 1];
    return [
      snapshot?.lyricsSource || "",
      lyrics.length,
      firstLine?.timeMs ?? "",
      firstLine?.text ?? "",
      lastLine?.timeMs ?? "",
      lastLine?.text ?? ""
    ].join("|");
  }

  function setLastSnapshot(snapshot: BridgeSnapshot, transport: BridgeTransport) {
    state.lastSnapshot = snapshot;
    if (transport === "http") {
      state.lastHttpSnapshotAt = Date.now();
    }
    const lyricsKey = createLyricsKey(snapshot);
    const pushKey = [
      snapshot.active,
      snapshot.title,
      snapshot.artist,
      snapshot.playing,
      snapshot.positionSeconds,
      snapshot.durationSeconds,
      snapshot.cover,
      snapshot.ncmId,
      snapshot.favorited,
      lyricsKey
    ].join("|");

    if (transport === "http" && pushKey !== state.lastSnapshotPushKey) {
      state.lastSnapshotPushKey = pushKey;
      onSnapshot({
        ...snapshot,
        updatedAt: Date.now()
      });
    }

    const logKey = [
      snapshot.active,
      snapshot.title,
      snapshot.artist,
      snapshot.playing,
      snapshot.durationSeconds,
      snapshot.bridgeStatus,
      lyricsKey
    ].join("|");

    if (logKey !== state.lastSnapshotLogKeysByTransport[transport]) {
      state.lastSnapshotLogKeysByTransport[transport] = logKey;
      logStartup("inflink-bridge-snapshot", {
        transport,
        active: snapshot.active,
        title: snapshot.title,
        artist: snapshot.artist,
        playing: snapshot.playing,
        durationSeconds: snapshot.durationSeconds,
        ncmId: snapshot.ncmId || "",
        bridgeStatus: snapshot.bridgeStatus,
        lyricsCount: Array.isArray(snapshot.lyrics) ? snapshot.lyrics.length : 0,
        lyricsSource: snapshot.lyricsSource || ""
      });
    }
  }

  function clearPendingCommand(result: MediaControlResult) {
    if (!state.pendingCommand) {
      return;
    }

    const command = state.pendingCommand;
    state.pendingCommand = undefined;
    clearTimeout(command.timeout);
    command.resolve(result);
  }

  function allocateCommandId() {
    return `${Date.now()}-${state.nextCommandId++}`;
  }

  const pendingCommandListeners = new Set<(command: PendingBridgeCommand) => void>();

  // Long-polling /command requests wait on this instead of the plugin asking
  // every 220 ms.
  function setPendingCommand(command: PendingBridgeCommand) {
    state.pendingCommand = command;
    for (const listener of [...pendingCommandListeners]) {
      listener(command);
    }
  }

  function onPendingCommand(listener: (command: PendingBridgeCommand) => void) {
    pendingCommandListeners.add(listener);
    return () => {
      pendingCommandListeners.delete(listener);
    };
  }

  return {
    state,
    allocateCommandId,
    clearPendingCommand,
    onPendingCommand,
    setLastSnapshot,
    setPendingCommand
  };
}

export type BridgeRuntime = ReturnType<typeof createBridgeRuntime>;

export {
  createBridgeRuntime
};
