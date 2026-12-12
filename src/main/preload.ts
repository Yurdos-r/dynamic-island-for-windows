import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
// Bundled into dist-electron/preload.js by scripts/build-main.mjs, so the
// sandboxed preload can share the contract with the main process.
import {
  IPC_CHANNELS,
  isIslandLayout,
  isIslandMode,
  isMediaControlAction,
  type IslandApi,
  type IslandLayout,
  type IslandMode,
  type MediaControlAction
} from "../shared/contracts";

function safeMode(mode: unknown): IslandMode {
  return isIslandMode(mode) ? mode : "idle";
}

function safeMediaAction(action: unknown): MediaControlAction | "" {
  return isMediaControlAction(action) ? action : "";
}

function safeLayout(layout: unknown): IslandLayout {
  return isIslandLayout(layout) ? layout : "top-center";
}

function safeId(id: unknown) {
  return typeof id === "string" ? id : "";
}

// Subscribes `callback` to a main-process channel; `map` turns the raw IPC
// payload into the value the renderer sees. Returns the unsubscribe function.
function subscribe<T>(channel: string, callback: (value: T) => void, map: (value: unknown) => T) {
  if (typeof callback !== "function") {
    return () => {};
  }

  const listener = (_event: IpcRendererEvent, value: unknown) => callback(map(value));
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

// Snapshots are built by the main process; the preload passes them through.
function passThrough<T>(value: unknown) {
  return value as T;
}

const api: IslandApi = {
  ready: () => ipcRenderer.send(IPC_CHANNELS.rendererReady),
  resize: (mode) => ipcRenderer.invoke(IPC_CHANNELS.resize, safeMode(mode)),
  setInteracting: (interacting) => ipcRenderer.invoke(IPC_CHANNELS.setInteracting, Boolean(interacting)),
  notifyPointerActivity: () => ipcRenderer.send(IPC_CHANNELS.pointerActivity),
  controlMedia: (action) => {
    const safeAction = safeMediaAction(action);
    return safeAction ? ipcRenderer.invoke(IPC_CHANNELS.mediaControl, safeAction) : Promise.resolve({ ok: false, available: false });
  },
  seekMedia: (seconds) => ipcRenderer.invoke(IPC_CHANNELS.mediaSeek, Number(seconds)),
  getUiSettings: () => ipcRenderer.invoke(IPC_CHANNELS.getUiSettings),
  setLayout: (layout) => ipcRenderer.invoke(IPC_CHANNELS.setLayout, safeLayout(layout)),
  setSystemMonitor: (enabled) => ipcRenderer.invoke(IPC_CHANNELS.setSystemMonitor, Boolean(enabled)),
  setKeyboardLockHints: (enabled) => ipcRenderer.invoke(IPC_CHANNELS.setKeyboardLockHints, Boolean(enabled)),
  setAgentMonitor: (enabled) => ipcRenderer.invoke(IPC_CHANNELS.setAgentMonitor, Boolean(enabled)),
  setAgentWebhook: (enabled) => ipcRenderer.invoke(IPC_CHANNELS.setAgentWebhook, Boolean(enabled)),
  setSystemArgus: (enabled) => ipcRenderer.invoke(IPC_CHANNELS.setSystemArgus, Boolean(enabled)),
  setStartup: (enabled) => ipcRenderer.invoke(IPC_CHANNELS.setStartup, Boolean(enabled)),
  writeClipboardText: (text) => ipcRenderer.invoke(IPC_CHANNELS.clipboardWrite, typeof text === "string" ? text : ""),
  acceptClipboardPending: (id) => ipcRenderer.invoke(IPC_CHANNELS.clipboardAcceptPending, safeId(id)),
  dismissClipboardPending: (id) => ipcRenderer.invoke(IPC_CHANNELS.clipboardDismissPending, safeId(id)),
  clearClipboardItems: () => ipcRenderer.invoke(IPC_CHANNELS.clipboardClear),
  removeClipboardItem: (id) => ipcRenderer.invoke(IPC_CHANNELS.clipboardRemove, safeId(id)),
  onModeRequest: (callback) => subscribe(IPC_CHANNELS.setMode, callback, safeMode),
  onAvoidScale: (callback) => subscribe(IPC_CHANNELS.avoidScale, callback, Number),
  onMediaUpdate: (callback) => subscribe(IPC_CHANNELS.mediaUpdate, callback, passThrough),
  onPrivacyUpdate: (callback) => subscribe(IPC_CHANNELS.privacyUpdate, callback, passThrough),
  onClipboardUpdate: (callback) => subscribe(IPC_CHANNELS.clipboardUpdate, callback, passThrough),
  onSystemUpdate: (callback) => subscribe(IPC_CHANNELS.systemUpdate, callback, passThrough),
  onKeyboardLockUpdate: (callback) => subscribe(IPC_CHANNELS.keyboardLockUpdate, callback, passThrough),
  onAgentsUpdate: (callback) => subscribe(IPC_CHANNELS.agentsUpdate, callback, passThrough),
  onLayoutChanged: (callback) => subscribe(IPC_CHANNELS.layoutChanged, callback, passThrough)
};

contextBridge.exposeInMainWorld("island", api);
