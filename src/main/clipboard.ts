import fs from "node:fs";
import path from "node:path";
import { clipboard } from "electron";
import { getUserDataPath } from "./app-paths";
import type { ClipboardItem, ClipboardSnapshot, ClipboardWriteResult } from "../shared/contracts";
import type { LogStartup } from "./logger";
import { asRecord, errorMessage } from "./util";

// island-helper's clipboard listener (native/sidecar-sources.ts).
export interface NativeClipboardListenerOptions {
  logStartup: LogStartup;
  onText: (text: string, source: string) => void;
  onReady: () => void;
  onUnavailable: () => void;
}

interface NativeClipboardListener {
  start(): boolean;
  stop(): void;
}

interface ClipboardMonitorOptions {
  logStartup?: LogStartup;
  emitSnapshot?: (snapshot: ClipboardSnapshot) => void;
  clipboardApi?: Pick<typeof clipboard, "readText" | "writeText">;
  historyPath?: string;
  platform?: string;
  createNativeClipboardListener?: (options: NativeClipboardListenerOptions) => NativeClipboardListener;
}

const CLIPBOARD_FALLBACK_POLL_INTERVAL = 750;
const CLIPBOARD_HISTORY_FILE_NAME = "clipboard-history.json";
const MAX_CLIPBOARD_ITEMS = 12;
const MAX_CLIPBOARD_TEXT_LENGTH = 6000;
const MAX_CLIPBOARD_PREVIEW_LENGTH = 160;

function normalizeClipboardText(value: unknown) {
  if (typeof value !== "string") {
    return "";
  }

  return value.replace(/\r\n/g, "\n").trim().slice(0, MAX_CLIPBOARD_TEXT_LENGTH);
}

function createClipboardPreview(text: string) {
  return text.replace(/\s+/g, " ").trim().slice(0, MAX_CLIPBOARD_PREVIEW_LENGTH);
}

function createClipboardItem(text: string): ClipboardItem {
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    text,
    preview: createClipboardPreview(text),
    copiedAt: Date.now()
  };
}

function normalizeClipboardHistoryItem(value: unknown): ClipboardItem | undefined {
  const raw = asRecord(value);
  const text = normalizeClipboardText(raw.text);

  if (!text) {
    return undefined;
  }

  const copiedAt = Number(raw.copiedAt);
  return {
    id: typeof raw.id === "string" && raw.id.trim() ? raw.id.trim().slice(0, 120) : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    text,
    preview: createClipboardPreview(text),
    copiedAt: Number.isFinite(copiedAt) && copiedAt > 0 ? copiedAt : Date.now()
  };
}

function sanitizeClipboardHistoryItems(rawItems: unknown): ClipboardItem[] {
  const deduped: ClipboardItem[] = [];
  const seenTexts = new Set<string>();

  if (!Array.isArray(rawItems)) {
    return deduped;
  }

  for (const rawItem of rawItems) {
    const item = normalizeClipboardHistoryItem(rawItem);

    if (!item || seenTexts.has(item.text)) {
      continue;
    }

    deduped.push(item);
    seenTexts.add(item.text);

    if (deduped.length >= MAX_CLIPBOARD_ITEMS) {
      break;
    }
  }

  return deduped;
}

function createClipboardHistoryPayload(items: unknown[]) {
  return {
    version: 1,
    items: sanitizeClipboardHistoryItems(items).map((item) => ({
      id: item.id,
      text: item.text,
      copiedAt: item.copiedAt
    }))
  };
}

function getClipboardHistoryPath(historyPath: string | undefined) {
  if (typeof historyPath === "string" && historyPath.trim()) {
    return historyPath;
  }

  return path.join(getUserDataPath(), CLIPBOARD_HISTORY_FILE_NAME);
}

function readClipboardHistory(historyPath: string, logStartup: LogStartup = () => {}) {
  try {
    const payload: unknown = JSON.parse(fs.readFileSync(historyPath, "utf8"));
    const items = sanitizeClipboardHistoryItems(Array.isArray(payload) ? payload : asRecord(payload).items);

    if (items.length > 0) {
      logStartup("clipboard-history-loaded", { count: items.length });
    }

    return items;
  } catch (caught) {
    const error = caught as NodeJS.ErrnoException;
    if (error?.code !== "ENOENT") {
      logStartup("clipboard-history-read-failed", {
        message: error?.message || String(error)
      });
    }

    return [];
  }
}

function writeClipboardHistory(historyPath: string, items: unknown[], logStartup: LogStartup = () => {}) {
  try {
    fs.mkdirSync(path.dirname(historyPath), { recursive: true });
    const tempPath = `${historyPath}.${process.pid}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify(createClipboardHistoryPayload(items), null, 2), "utf8");
    fs.renameSync(tempPath, historyPath);
  } catch (error) {
    logStartup("clipboard-history-write-failed", {
      message: errorMessage(error)
    });
  }
}

function createClipboardMonitor(options: ClipboardMonitorOptions = {}) {
  const logStartup = options.logStartup ?? (() => {});
  const emitSnapshot = options.emitSnapshot ?? (() => {});
  const clipboardApi = options.clipboardApi || clipboard;
  const historyPath = getClipboardHistoryPath(options.historyPath);
  const platform = options.platform || process.platform;
  // island-helper's clipboard listener; without it the clipboard is polled.
  const nativeClipboardListenerFactory = options.createNativeClipboardListener;
  let pollTimer: NodeJS.Timeout | undefined;
  let nativeListener: NativeClipboardListener | undefined;
  let historyLoaded = false;
  let initialSnapshotEmitted = false;
  let dismissedText = "";
  let lastText = "";
  let pendingItem: ClipboardItem | undefined;
  let items: ClipboardItem[] = [];

  function buildSnapshot(item: ClipboardItem | undefined): ClipboardSnapshot {
    return {
      active: Boolean(item),
      text: item?.text || "",
      preview: item?.preview || "",
      pending: pendingItem,
      items,
      updatedAt: Date.now()
    };
  }

  function rememberText(text: string) {
    ensureHistoryLoaded();
    const normalizedText = normalizeClipboardText(text);

    if (!normalizedText) {
      return undefined;
    }

    items = [
      createClipboardItem(normalizedText),
      ...items.filter((item) => item.text !== normalizedText)
    ].slice(0, MAX_CLIPBOARD_ITEMS);

    writeClipboardHistory(historyPath, items, logStartup);
    return items[0];
  }

  function ensureHistoryLoaded() {
    if (historyLoaded) {
      return;
    }

    items = readClipboardHistory(historyPath, logStartup);
    historyLoaded = true;
  }

  function emitInitialSnapshot() {
    if (initialSnapshotEmitted) {
      return;
    }

    initialSnapshotEmitted = true;
    if (items.length > 0) {
      emitSnapshot(buildSnapshot(items[0]));
    }
  }

  function commitText(text: string) {
    const item = rememberText(text);
    if (!item) {
      return;
    }

    pendingItem = undefined;
    dismissedText = "";
    // Lengths only: copied text (passwords, tokens) must not end up in the log.
    logStartup("clipboard-commit", {
      length: item.text.length
    });
    emitSnapshot(buildSnapshot(item));
  }

  function emitPendingText(text: string, source: string) {
    const normalizedText = normalizeClipboardText(text);

    if (!normalizedText) {
      return;
    }

    pendingItem = createClipboardItem(normalizedText);
    logStartup("clipboard-pending", {
      source,
      length: pendingItem.text.length
    });
    emitSnapshot(buildSnapshot(pendingItem));
  }

  function handleIncomingText(text: string, source: string) {
    const normalizedText = normalizeClipboardText(text);

    if (!normalizedText) {
      return;
    }

    if (normalizedText === lastText) {
      const canRepeatDismissedNativeText = !pendingItem && source !== "fallback-poll" && normalizedText === dismissedText;
      if (!canRepeatDismissedNativeText) {
        return;
      }
    }

    dismissedText = "";
    lastText = normalizedText;
    emitPendingText(normalizedText, source);
  }

  function markPendingDismissed() {
    if (!pendingItem) {
      return;
    }

    dismissedText = pendingItem.text === lastText ? pendingItem.text : "";
  }

  function poll() {
    const text = normalizeClipboardText(clipboardApi.readText());

    handleIncomingText(text, "fallback-poll");
  }

  function startFallbackPolling() {
    if (pollTimer) {
      return;
    }

    pollTimer = setInterval(poll, CLIPBOARD_FALLBACK_POLL_INTERVAL);
    logStartup("clipboard-fallback-polling", {
      interval: CLIPBOARD_FALLBACK_POLL_INTERVAL
    });
  }

  function stopFallbackPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
  }

  function start() {
    if (nativeListener || pollTimer) {
      return;
    }

    ensureHistoryLoaded();
    emitInitialSnapshot();
    lastText = normalizeClipboardText(clipboardApi.readText());

    if (platform === "win32" && typeof nativeClipboardListenerFactory === "function") {
      nativeListener = nativeClipboardListenerFactory({
        logStartup,
        onText: handleIncomingText,
        onReady: stopFallbackPolling,
        onUnavailable: startFallbackPolling
      });

      const nativeStarted = nativeListener.start();
      if (nativeStarted) {
        return;
      }
    }

    startFallbackPolling();
  }

  function stop() {
    stopFallbackPolling();
    nativeListener?.stop();
    nativeListener = undefined;
  }

  function writeText(text: string): ClipboardWriteResult {
    const normalizedText = normalizeClipboardText(text);

    if (!normalizedText) {
      return { ok: false, error: "Clipboard text is empty." };
    }

    clipboardApi.writeText(normalizedText);
    lastText = normalizedText;
    commitText(normalizedText);
    return { ok: true };
  }

  function acceptPending(id: string): ClipboardWriteResult {
    if (!pendingItem || (id && pendingItem.id !== id)) {
      return { ok: false, error: "No pending clipboard item." };
    }

    commitText(pendingItem.text);
    return { ok: true };
  }

  function dismissPending(id: string): ClipboardWriteResult {
    if (!pendingItem || (id && pendingItem.id !== id)) {
      return { ok: true };
    }

    markPendingDismissed();
    pendingItem = undefined;
    emitSnapshot(buildSnapshot(items[0]));
    return { ok: true };
  }

  function clearItems(): ClipboardWriteResult {
    ensureHistoryLoaded();
    items = [];
    writeClipboardHistory(historyPath, items, logStartup);
    emitSnapshot(buildSnapshot(undefined));
    return { ok: true };
  }

  function removeItem(id: string): ClipboardWriteResult {
    if (!id) {
      return { ok: false, error: "Clipboard item id is required." };
    }

    ensureHistoryLoaded();
    const previousLength = items.length;
    items = items.filter((item) => item.id !== id);

    if (items.length !== previousLength) {
      writeClipboardHistory(historyPath, items, logStartup);
      emitSnapshot(buildSnapshot(items[0]));
    }

    return { ok: true };
  }

  function getSnapshot() {
    ensureHistoryLoaded();
    return buildSnapshot(items[0]);
  }

  return {
    start,
    stop,
    writeText,
    acceptPending,
    dismissPending,
    clearItems,
    removeItem,
    getSnapshot
  };
}

export type ClipboardMonitor = ReturnType<typeof createClipboardMonitor>;

export {
  createClipboardMonitor,
  readClipboardHistory,
  sanitizeClipboardHistoryItems,
  writeClipboardHistory
};
