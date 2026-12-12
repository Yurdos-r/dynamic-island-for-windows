import type { IpcMain, IpcMainEvent, IpcMainInvokeEvent } from "electron";
import {
  IPC_CHANNELS,
  isMediaControlAction,
  type ClipboardWriteResult,
  type IslandMode,
  type MediaControlAction,
  type MediaControlResult,
  type UiSettings
} from "../shared/contracts";

type SenderEvent = IpcMainEvent | IpcMainInvokeEvent;
type Awaitable<T> = T | Promise<T>;

// Renderer values arrive unchecked; the handlers below validate them, and the
// window manager and settings store validate mode and layout again.
interface IslandIpcHandlerOptions {
  ipcMain: Pick<IpcMain, "on" | "handle">;
  assertMainFrameSender?: (event: SenderEvent) => boolean;
  assertSystemFrameSender?: (event: SenderEvent) => boolean;
  getCurrentMode?: () => IslandMode;
  getUiSettings?: () => UiSettings;
  onMainRendererReady?: (event: IpcMainEvent) => void;
  onSystemRendererReady?: (event: IpcMainEvent) => void;
  wakeMainHover?: () => void;
  wakeSystemHover?: () => void;
  resizeIsland?: (mode: unknown) => unknown;
  resizeSystemIsland?: (mode: unknown) => unknown;
  applyLayout?: (layout: unknown) => unknown;
  applySystemMonitorEnabled?: (enabled: boolean) => unknown;
  applyKeyboardLockHintsEnabled?: (enabled: boolean) => unknown;
  applyStartupEnabled?: (enabled: boolean) => unknown;
  applyAgentMonitorEnabled?: (enabled: boolean) => unknown;
  applyAgentWebhookEnabled?: (enabled: boolean) => unknown;
  applySystemArgusEnabled?: (enabled: boolean) => unknown;
  setMainInteracting?: (interacting: boolean) => unknown;
  setSystemInteracting?: (interacting: boolean) => unknown;
  controlMedia?: (action: MediaControlAction) => Awaitable<MediaControlResult>;
  seekMedia?: (seconds: number) => Awaitable<MediaControlResult>;
  writeClipboardText?: (text: string) => ClipboardWriteResult;
  acceptClipboardPending?: (id: string) => ClipboardWriteResult;
  dismissClipboardPending?: (id: string) => ClipboardWriteResult;
  clearClipboardItems?: () => ClipboardWriteResult;
  removeClipboardItem?: (id: string) => ClipboardWriteResult;
}

function registerIslandIpcHandlers(options: IslandIpcHandlerOptions) {
  const ipcMain = options.ipcMain;

  if (!ipcMain) {
    throw new Error("ipcMain is required to register island IPC handlers.");
  }

  const assertMainFrameSender = options.assertMainFrameSender || (() => false);
  const assertSystemFrameSender = options.assertSystemFrameSender || (() => false);
  const getCurrentMode = options.getCurrentMode || ((): IslandMode => "idle");
  const getUiSettings =
    options.getUiSettings ||
    ((): UiSettings => ({
      layout: "top-center",
      systemMonitorEnabled: true,
      keyboardLockHintsEnabled: true,
      startupEnabled: false,
      agentMonitorEnabled: true,
      agentWebhookEnabled: false,
      systemArgusEnabled: false
    }));
  const onMainRendererReady = options.onMainRendererReady || (() => {});
  const onSystemRendererReady = options.onSystemRendererReady || (() => {});

  ipcMain.on(IPC_CHANNELS.rendererReady, (event) => {
    if (assertSystemFrameSender(event)) {
      onSystemRendererReady(event);
      return;
    }

    if (assertMainFrameSender(event)) {
      onMainRendererReady(event);
    }
  });

  // The pointer reached a window's hit region: switch hover detection to its fast rate.
  ipcMain.on(IPC_CHANNELS.pointerActivity, (event) => {
    if (assertSystemFrameSender(event)) {
      options.wakeSystemHover?.();
      return;
    }

    if (assertMainFrameSender(event)) {
      options.wakeMainHover?.();
    }
  });

  ipcMain.handle(IPC_CHANNELS.resize, (event, mode) => {
    if (assertSystemFrameSender(event)) {
      return options.resizeSystemIsland?.(mode);
    }

    if (!assertMainFrameSender(event)) {
      return getCurrentMode();
    }

    return options.resizeIsland?.(mode);
  });

  ipcMain.handle(IPC_CHANNELS.getUiSettings, () => getUiSettings());

  ipcMain.handle(IPC_CHANNELS.setLayout, (event, nextLayout) => {
    if (!assertMainFrameSender(event)) {
      return getUiSettings().layout;
    }

    return options.applyLayout?.(nextLayout);
  });

  ipcMain.handle(IPC_CHANNELS.setSystemMonitor, (event, enabled: unknown) => {
    if (!assertMainFrameSender(event)) {
      return getUiSettings().systemMonitorEnabled;
    }

    return options.applySystemMonitorEnabled?.(Boolean(enabled));
  });

  ipcMain.handle(IPC_CHANNELS.setKeyboardLockHints, (event, enabled: unknown) => {
    if (!assertMainFrameSender(event)) {
      return getUiSettings().keyboardLockHintsEnabled;
    }

    return options.applyKeyboardLockHintsEnabled?.(Boolean(enabled));
  });

  ipcMain.handle(IPC_CHANNELS.setStartup, (event, enabled: unknown) => {
    if (!assertMainFrameSender(event)) {
      return getUiSettings().startupEnabled;
    }

    return options.applyStartupEnabled?.(Boolean(enabled));
  });

  ipcMain.handle(IPC_CHANNELS.setAgentMonitor, (event, enabled: unknown) => {
    if (!assertMainFrameSender(event)) {
      return getUiSettings().agentMonitorEnabled;
    }

    return options.applyAgentMonitorEnabled?.(Boolean(enabled));
  });

  ipcMain.handle(IPC_CHANNELS.setAgentWebhook, (event, enabled: unknown) => {
    if (!assertMainFrameSender(event)) {
      return getUiSettings().agentWebhookEnabled;
    }

    return options.applyAgentWebhookEnabled?.(Boolean(enabled));
  });

  ipcMain.handle(IPC_CHANNELS.setSystemArgus, (event, enabled: unknown) => {
    if (!assertMainFrameSender(event)) {
      return getUiSettings().systemArgusEnabled;
    }

    return options.applySystemArgusEnabled?.(Boolean(enabled));
  });

  ipcMain.handle(IPC_CHANNELS.setInteracting, (event, interacting) => {
    if (assertSystemFrameSender(event)) {
      return options.setSystemInteracting?.(Boolean(interacting));
    }

    if (!assertMainFrameSender(event)) {
      return false;
    }

    return options.setMainInteracting?.(Boolean(interacting));
  });

  ipcMain.handle(IPC_CHANNELS.mediaControl, (event, action: unknown) => {
    if (!assertMainFrameSender(event) || !isMediaControlAction(action)) {
      return { ok: false, available: false };
    }

    return options.controlMedia?.(action) ?? { ok: false, available: false };
  });

  ipcMain.handle(IPC_CHANNELS.mediaSeek, (event, seconds: unknown) => {
    if (!assertMainFrameSender(event) || typeof seconds !== "number" || !Number.isFinite(seconds)) {
      return { ok: false, available: false };
    }

    return options.seekMedia?.(Math.max(0, Math.round(seconds))) ?? { ok: false, available: false };
  });

  ipcMain.handle(IPC_CHANNELS.clipboardWrite, (event, text: unknown) => {
    if (!assertMainFrameSender(event)) {
      return { ok: false, error: "Invalid sender." };
    }

    return options.writeClipboardText?.(typeof text === "string" ? text : "") ?? { ok: false, error: "Clipboard monitor is not available." };
  });

  ipcMain.handle(IPC_CHANNELS.clipboardAcceptPending, (event, id) => {
    if (!assertMainFrameSender(event)) {
      return { ok: false, error: "Invalid sender." };
    }

    return options.acceptClipboardPending?.(typeof id === "string" ? id : "") ?? {
      ok: false,
      error: "Clipboard monitor is not available."
    };
  });

  ipcMain.handle(IPC_CHANNELS.clipboardDismissPending, (event, id) => {
    if (!assertMainFrameSender(event)) {
      return { ok: false, error: "Invalid sender." };
    }

    return options.dismissClipboardPending?.(typeof id === "string" ? id : "") ?? {
      ok: false,
      error: "Clipboard monitor is not available."
    };
  });

  ipcMain.handle(IPC_CHANNELS.clipboardClear, (event) => {
    if (!assertMainFrameSender(event)) {
      return { ok: false, error: "Invalid sender." };
    }

    return options.clearClipboardItems?.() ?? { ok: false, error: "Clipboard monitor is not available." };
  });

  ipcMain.handle(IPC_CHANNELS.clipboardRemove, (event, id) => {
    if (!assertMainFrameSender(event)) {
      return { ok: false, error: "Invalid sender." };
    }

    return options.removeClipboardItem?.(typeof id === "string" ? id : "") ?? {
      ok: false,
      error: "Clipboard monitor is not available."
    };
  });
}

export {
  registerIslandIpcHandlers
};
