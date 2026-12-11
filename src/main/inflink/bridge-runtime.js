function createBridgeRuntime(options = {}) {
  const logStartup = typeof options.logStartup === "function" ? options.logStartup : () => {};
  const onSnapshot = typeof options.onSnapshot === "function" ? options.onSnapshot : () => {};

  /**
   * @type {{
   *   server: import("node:http").Server | undefined,
   *   startPromise: Promise<unknown> | undefined,
   *   pendingCommand: { timeout: ReturnType<typeof setTimeout>, resolve: (result: any) => void, [key: string]: any } | undefined,
   *   lastResult: any,
   *   lastSnapshot: any,
   *   lastHttpSnapshotAt: number,
   *   lastSnapshotLogKeysByTransport: Record<string, string>,
   *   lastSnapshotPushKey: string,
   *   fileResultTimer: ReturnType<typeof setInterval> | undefined,
   *   nextCommandId: number
   * }}
   */
  const state = {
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

  function createLyricsKey(snapshot) {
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

  function setLastSnapshot(snapshot, transport) {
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

  function clearPendingCommand(result) {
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

  const pendingCommandListeners = new Set();

  // Long-polling /command requests wait on this instead of the plugin asking
  // every 220 ms.
  function setPendingCommand(command) {
    state.pendingCommand = command;
    for (const listener of [...pendingCommandListeners]) {
      listener(command);
    }
  }

  function onPendingCommand(listener) {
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

module.exports = {
  createBridgeRuntime
};
