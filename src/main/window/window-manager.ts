// The two island windows and the policies that differ between them:
// - main: the island (index.html), always present while the app runs;
// - system: the system monitor capsule (system.html), only in the classic
//   layout with the monitor on, parked off-screen while the taskbar is hidden.
// Also routes provider snapshots to the right renderer.
import path from "node:path";
import { screen as electronScreen } from "electron";
import type { IpcMainEvent, IpcMainInvokeEvent } from "electron";
import { IPC_CHANNELS } from "../../shared/contracts";
import { VALID_LAYOUTS, type IslandLayout, type IslandMode } from "./config";
import { createMainHoverController, createSystemHoverController } from "./interaction";
import {
  coerceIslandMode,
  computeAvoidScale,
  createLayoutTaskbarPolicy,
  getMainIslandLocalRect,
  getMainStageMetrics,
  getSystemIslandLocalRect,
  getSystemStageMetrics,
  getWindowHeightForMode,
  resolveModeForMediaState,
  type UiSettings
} from "./layout";
import {
  createIslandBrowserWindow,
  createIslandSurface,
  type CreateBrowserWindow,
  type LoadRendererEntry,
  type LogStartup,
  type ScreenApi
} from "./surface";
import { createSystemWindowVisibilityManager, hideWindow, showWindow } from "./visibility";

export interface IslandWindowManagerOptions {
  loadRendererEntry: LoadRendererEntry;
  getDevServerUrl?: () => string;
  logStartup?: LogStartup;
  writeUiSettings?: (patch: Partial<UiSettings>) => void;
  validLayouts?: ReadonlySet<string>;
  /** As read from settings.json; an unknown layout falls back to top-center. */
  initialUiSettings?: { layout?: string; systemMonitorEnabled?: boolean; keyboardLockHintsEnabled?: boolean };
  opaqueWindow?: boolean;
  preloadPath?: string;
  iconPath?: string;
  /** Called with the system monitor setting whenever it may have changed. */
  onSystemMonitorRunningChange?: (enabled: boolean) => void;
  // For tests.
  screen?: ScreenApi;
  createBrowserWindow?: CreateBrowserWindow;
}

interface Snapshot {
  active?: boolean;
  visible?: boolean;
  available?: boolean;
  left?: number;
}

// Modes the main island keeps when its window loses focus.
const MAIN_MODES_KEPT_ON_BLUR = new Set<IslandMode>([
  "expanded",
  "clipboard",
  "settings",
  "keyboard-lock",
  "privacy",
  "privacy-expanded"
]);

// The system capsule only has these modes.
const SYSTEM_MODES = new Set<IslandMode>(["idle", "hover", "expanded"]);

export function createIslandWindowManager(options: IslandWindowManagerOptions) {
  if (typeof options.loadRendererEntry !== "function") {
    throw new Error("loadRendererEntry is required to create the island window manager.");
  }

  const logStartup: LogStartup = options.logStartup || (() => {});
  const validLayouts = options.validLayouts || VALID_LAYOUTS;
  const writeUiSettings = options.writeUiSettings || (() => {});
  const opaqueWindow = Boolean(options.opaqueWindow);
  const onSystemMonitorRunningChange = options.onSystemMonitorRunningChange || (() => {});
  const initial = options.initialUiSettings || {};
  const screen = options.screen || electronScreen;

  const state = {
    layout: (initial.layout && validLayouts.has(initial.layout) ? initial.layout : "top-center") as IslandLayout,
    systemMonitorEnabled: initial.systemMonitorEnabled !== false,
    keyboardLockHintsEnabled: initial.keyboardLockHintsEnabled !== false,
    taskbarVisible: true,
    taskbarIconLeft: 0,
    mediaActive: false,
    privacyActive: false
  };

  const deps = {
    logStartup,
    getTaskbarVisible: () => state.taskbarVisible,
    screen,
    createBrowserWindow: options.createBrowserWindow || createIslandBrowserWindow,
    loadRendererEntry: options.loadRendererEntry,
    getDevServerUrl: options.getDevServerUrl,
    opaqueWindow,
    // main and preload are bundled side by side into dist-electron/.
    preloadPath: options.preloadPath || path.join(__dirname, "preload.js"),
    iconPath: options.iconPath
  };

  const main = createIslandSurface(
    {
      logPrefix: "",
      page: "index.html",
      rendererLabel: "main",
      normalizeMode: (mode) =>
        resolveModeForMediaState(mode, { mediaActive: state.mediaActive, privacyActive: state.privacyActive }),
      stageMetrics: (display, windowHeight) => getMainStageMetrics({ display, layout: state.layout, windowHeight }),
      localRect: (input) => getMainIslandLocalRect({ ...input, layout: state.layout }),
      createHover: (hooks) => createMainHoverController({ ...hooks, isPrivacyActive: () => state.privacyActive }),
      onModeChanged: () => sendAvoidScale(),
      clearHoverWhileInteracting: true,
      stageLogDetails: () => ({ taskbarIconLeft: state.taskbarIconLeft, stageWidthFixed: true, layout: state.layout })
    },
    deps
  );

  const system = createIslandSurface(
    {
      logPrefix: "system-",
      page: "system.html",
      rendererLabel: "system",
      normalizeMode: (mode) => {
        const coerced = coerceIslandMode(mode);
        return SYSTEM_MODES.has(coerced) ? coerced : "idle";
      },
      stageMetrics: (display, windowHeight) => {
        const metrics = getSystemStageMetrics({ display, windowHeight });
        return { position: metrics.position, stageWidth: metrics.systemStageWidth };
      },
      localRect: (input) => getSystemIslandLocalRect(input),
      resolvePosition: (position) => ({ x: position.x, y: systemVisibility.resolveY(position.y) }),
      createHover: (hooks) => createSystemHoverController(hooks)
    },
    deps
  );

  const systemVisibility = createSystemWindowVisibilityManager({
    getWindow: () => system.window,
    isRendererReady: () => system.rendererReady,
    logStartup,
    collapseToIdle: () => system.resetToIdle(),
    reposition: () => system.reposition(),
    raise: (force) => system.raiseForPointer(force),
    restoreHitState: () => system.restoreHitState()
  });

  function sendAvoidScale() {
    if (!main.canSend()) {
      return;
    }

    main.send(
      IPC_CHANNELS.avoidScale,
      computeAvoidScale({
        layout: state.layout,
        taskbarIconLeft: state.taskbarIconLeft,
        display: main.getNearestDisplay(),
        currentMode: main.mode
      })
    );
  }

  function syncSystemMonitorRunning() {
    onSystemMonitorRunningChange(state.systemMonitorEnabled);
  }

  const layoutPolicy = createLayoutTaskbarPolicy({
    validLayouts,
    getLayout: () => state.layout,
    setLayoutValue: (value) => {
      state.layout = value;
    },
    getSystemMonitorEnabled: () => state.systemMonitorEnabled,
    setSystemMonitorEnabledValue: (value) => {
      state.systemMonitorEnabled = value;
    },
    getKeyboardLockHintsEnabled: () => state.keyboardLockHintsEnabled,
    setKeyboardLockHintsEnabledValue: (value) => {
      state.keyboardLockHintsEnabled = value;
    },
    getTaskbarVisible: () => state.taskbarVisible,
    setTaskbarVisibleValue: (value) => {
      state.taskbarVisible = value;
    },
    getMainWindow: () => main.window,
    getSystemWindow: () => system.window,
    isRendererReady: () => main.rendererReady,
    isSystemRendererReady: () => system.rendererReady,
    logStartup,
    writeUiSettings,
    repositionMainWindow: () => main.reposition(),
    showMainWindow: () => showWindow(main.window, main.raiseForPointer),
    hideMainWindow: () => hideWindow(main.window),
    showSystemWindow: () => systemVisibility.show(),
    hideSystemWindow: () => systemVisibility.hide(),
    createSystemWindow: () => createSystemWindow(),
    closeSystemWindow: () => closeSystemWindow(),
    sendAvoidScale,
    syncSystemMonitorRunning
  });

  const systemWindowShouldShow = () => layoutPolicy.systemWindowShouldShow();

  // ------------------------------------------------------------ main window

  function showMain() {
    const win = main.window;
    if (!win) {
      return;
    }
    main.resize(main.mode);
    win.show();
    main.raiseForPointer(true);
  }

  function createWindow() {
    const existing = main.window;
    if (existing) {
      logStartup("reuse-window", existing.getBounds());
      main.reposition();
      existing.show();
      main.raiseForPointer(true);
      return existing;
    }

    main.windowHeight = getWindowHeightForMode(main.mode);
    const position = main.stagePosition(main.windowHeight);
    logStartup("create-window", { ...position, opaqueWindow });

    return main.open(position, {
      onReadyToShow: showMain,
      onDidFinishLoad: () => {
        if (!main.window?.isVisible()) {
          showMain();
        }
      },
      onBlur: () => {
        if (!MAIN_MODES_KEPT_ON_BLUR.has(main.mode)) {
          main.requestMode("idle");
        }
      }
    });
  }

  function handleMainRendererReady() {
    const win = main.window;
    if (!win) {
      return;
    }

    main.rendererReady = true;
    logStartup("renderer-ready", win.getBounds());
    main.resize(main.mode);

    if (state.taskbarVisible) {
      win.show();
      main.raiseForPointer(true);
    }

    main.startHover();
    sendAvoidScale();
    main.send(IPC_CHANNELS.layoutChanged, layoutPolicy.getUiSettings());
    // The island shows system metrics too (top-center), so the monitor must
    // not wait for the system window, which only exists in the classic layout.
    syncSystemMonitorRunning();
  }

  // ---------------------------------------------------------- system window

  function showSystemIfWanted() {
    const win = system.window;
    if (!win) {
      return;
    }
    system.resize(system.mode);
    if (state.taskbarVisible && systemWindowShouldShow()) {
      win.show();
      system.raiseForPointer(true);
    }
  }

  function createSystemWindow() {
    const existing = system.window;
    if (existing) {
      logStartup("reuse-system-window", existing.getBounds());
      if (systemWindowShouldShow()) {
        systemVisibility.show();
      }
      return existing;
    }

    system.mode = "idle";
    system.windowHeight = getWindowHeightForMode("idle");
    const position = system.stagePosition(system.windowHeight);
    logStartup("create-system-window", { ...position, opaqueWindow });

    return system.open(position, {
      onReadyToShow: showSystemIfWanted,
      onDidFinishLoad: () => {
        if (!system.window?.isVisible()) {
          showSystemIfWanted();
        }
      },
      onBlur: () => {
        if (system.mode !== "idle") {
          system.requestMode("idle");
        }
      }
    });
  }

  // Creates the system window only when the current layout/settings show it.
  function ensureSystemWindow() {
    return systemWindowShouldShow() ? createSystemWindow() : undefined;
  }

  function closeSystemWindow() {
    const win = system.window;
    if (!win) {
      return;
    }

    logStartup("close-system-window", { layout: state.layout, systemMonitorEnabled: state.systemMonitorEnabled });
    system.stopHover();
    system.rendererReady = false;
    win.close();
  }

  function handleSystemRendererReady() {
    const win = system.window;
    if (!win) {
      return;
    }

    system.rendererReady = true;
    logStartup("system-renderer-ready", win.getBounds());
    system.resize(system.mode);

    if (state.taskbarVisible && systemWindowShouldShow()) {
      systemVisibility.show();
    } else {
      systemVisibility.parkWithoutFade();
    }

    system.startHover();
    syncSystemMonitorRunning();
  }

  // Tray "show": bring both back and peek.
  function showExistingWindow() {
    if (!main.alive()) {
      createWindow();
    }
    if (!system.alive() && systemWindowShouldShow()) {
      createSystemWindow();
    }

    const win = main.window;
    if (win) {
      main.reposition();
      win.show();
      main.raiseForPointer(true);
      main.requestMode(
        state.privacyActive && (main.mode === "privacy" || main.mode === "privacy-expanded")
          ? main.mode
          : state.privacyActive
            ? "privacy"
            : "peek"
      );
    }

    if (system.alive()) {
      if (systemWindowShouldShow()) {
        systemVisibility.show();
      } else {
        systemVisibility.parkWithoutFade();
      }
    }
  }

  function repositionAllStageWindows() {
    main.reposition();
    system.reposition();
  }

  // -------------------------------------------------------------- snapshots

  function handleMediaSnapshot(snapshot: Snapshot) {
    state.mediaActive = Boolean(snapshot?.active);
    if (main.canSend()) {
      main.send(IPC_CHANNELS.mediaUpdate, snapshot);
      if (!state.mediaActive && !state.privacyActive && (main.mode === "hover" || main.mode === "expanded")) {
        main.requestMode("idle");
      }
    }
  }

  function handleClipboardSnapshot(snapshot: unknown) {
    main.send(IPC_CHANNELS.clipboardUpdate, snapshot);
  }

  function handlePrivacySnapshot(snapshot: Snapshot) {
    const nextPrivacyActive = Boolean(snapshot?.active);
    const privacyJustActivated = !state.privacyActive && nextPrivacyActive;
    state.privacyActive = nextPrivacyActive;
    if (main.canSend()) {
      main.send(IPC_CHANNELS.privacyUpdate, snapshot);
      if (
        privacyJustActivated &&
        main.mode !== "privacy" &&
        main.mode !== "privacy-expanded" &&
        main.mode !== "clipboard" &&
        main.mode !== "clipboard-prompt"
      ) {
        main.requestMode("privacy");
      }
    }
  }

  // Top-center shows system metrics in the island itself.
  function handleSystemSnapshot(snapshot: unknown) {
    if (state.layout === "top-center") {
      main.send(IPC_CHANNELS.systemUpdate, snapshot);
    } else {
      system.send(IPC_CHANNELS.systemUpdate, snapshot);
    }
  }

  function handleKeyboardLockSnapshot(snapshot: unknown) {
    if (state.keyboardLockHintsEnabled) {
      main.send(IPC_CHANNELS.keyboardLockUpdate, snapshot);
    }
  }

  function handleAgentsSnapshot(snapshot: unknown) {
    main.send(IPC_CHANNELS.agentsUpdate, snapshot);
  }

  function handleTaskbarSnapshot(snapshot: Snapshot) {
    layoutPolicy.applyTaskbarVisibility(snapshot?.visible);

    const nextLeft = snapshot?.available && Number.isFinite(snapshot.left) ? Number(snapshot.left) : 0;
    if (nextLeft === state.taskbarIconLeft) {
      return;
    }

    state.taskbarIconLeft = nextLeft;
    repositionAllStageWindows();
    sendAvoidScale();
  }

  function dispose() {
    main.stopHover();
    system.stopHover();
  }

  return {
    applyKeyboardLockHintsEnabled: layoutPolicy.applyKeyboardLockHintsEnabled,
    applyLayout: layoutPolicy.applyLayout,
    applySystemMonitorEnabled: layoutPolicy.applySystemMonitorEnabled,
    assertMainFrameSender: (event: IpcMainEvent | IpcMainInvokeEvent) => main.ownsSender(event),
    assertSystemFrameSender: (event: IpcMainEvent | IpcMainInvokeEvent) => system.ownsSender(event),
    createSystemWindow,
    createWindow,
    dispose,
    ensureSystemWindow,
    getCurrentMode: () => main.mode,
    getMainWindow: () => main.window,
    getUiSettings: layoutPolicy.getUiSettings,
    handleAgentsSnapshot,
    handleClipboardSnapshot,
    handleKeyboardLockSnapshot,
    handleMainRendererReady,
    handleMediaSnapshot,
    handlePrivacySnapshot,
    handleSystemRendererReady,
    handleSystemSnapshot,
    handleTaskbarSnapshot,
    repositionAllStageWindows,
    repositionStageWindow: () => main.reposition(),
    requestIslandMode: (mode: unknown) => main.requestMode(mode),
    resizeIsland: (mode: unknown) => main.resize(mode),
    resizeSystemIsland: (mode: unknown) => system.resize(mode),
    setMainInteracting: (value: unknown) => main.setInteracting(value),
    setSystemInteracting: (value: unknown) => system.setInteracting(value),
    showExistingWindow,
    wakeHoverDetection: () => main.wakeHover(),
    wakeSystemHoverDetection: () => system.wakeHover()
  };
}

export type IslandWindowManager = ReturnType<typeof createIslandWindowManager>;
