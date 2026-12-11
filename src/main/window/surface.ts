// One island window ("surface"): the BrowserWindow and everything that is the
// same for the main island and the system monitor capsule. Its stage geometry,
// mode, hit shape, mouse passthrough, raise-on-pointer and hover loop. What
// differs between the two (which page, how a mode is normalized, where the
// stage goes, what happens on create/ready/blur) comes from the SurfaceSpec
// and from window-manager.ts.
import { BrowserWindow, screen as electronScreen } from "electron";
import type { BrowserWindowConstructorOptions, Display, IpcMainEvent, IpcMainInvokeEvent } from "electron";
import { IPC_CHANNELS } from "../../shared/island-contracts";
import {
  COLLAPSE_HIT_AREA_HOLD_MS,
  HOVER_DETECTION,
  MIN_ANIMATION_WINDOW_HEIGHT,
  NATIVE_HIT_SHAPE,
  NATIVE_HIT_SHAPE_PADDING,
  RAISE_ON_POINTER_INTERVAL_MS,
  STAGE_SIZE,
  type HoverDetection,
  type IslandMode
} from "./config";
import {
  createHitTargetManager,
  createPointerWindowController,
  type HoverController
} from "./interaction";
import { getModeArea, getWindowHeightForMode, pointInRect, type LocalRectInput, type Point, type Rect } from "./layout";

export type LogStartup = (event: string, details?: unknown) => void;

export type ScreenApi = Pick<typeof electronScreen, "getCursorScreenPoint" | "getDisplayNearestPoint" | "getPrimaryDisplay">;

export interface WindowFactoryOptions {
  width: number;
  height: number;
  position: Point;
  opaqueWindow: boolean;
  preloadPath: string;
  iconPath?: string;
}

export type CreateBrowserWindow = (options: WindowFactoryOptions) => BrowserWindow;

export type LoadRendererEntry = (
  win: BrowserWindow,
  htmlFile: string,
  label: string,
  options: { getDevServerUrl?: () => string; logStartup: LogStartup }
) => void;

export interface SurfaceSpec {
  /** Prefix for this window's log events: "" for the main island, "system-" for the monitor. */
  logPrefix: string;
  page: string;
  rendererLabel: string;
  normalizeMode(mode: unknown): IslandMode;
  stageMetrics(display: Display, windowHeight: number): { position: Point; stageWidth: number };
  localRect(input: LocalRectInput): Rect;
  /** Final say on the window position (the system window parks off-screen). */
  resolvePosition?(position: Point): Point;
  createHover(hooks: {
    hoverDetection: HoverDetection;
    getCurrentMode: () => IslandMode;
    isPointerInsideCard: (padding: number) => boolean;
    requestIslandMode: (mode: IslandMode) => void;
    updateMousePassthrough: () => void;
  }): HoverController;
  /** Runs after a resize changed the mode. */
  onModeChanged?(previous: IslandMode, next: IslandMode): void;
  /** Whether renderer interaction (dragging, editing) cancels pending hover open/close. */
  clearHoverWhileInteracting?: boolean;
  stageLogDetails?(): Record<string, unknown>;
}

export interface SurfaceDeps {
  logStartup: LogStartup;
  getTaskbarVisible(): boolean;
  screen: ScreenApi;
  createBrowserWindow: CreateBrowserWindow;
  loadRendererEntry: LoadRendererEntry;
  getDevServerUrl?: () => string;
  opaqueWindow: boolean;
  preloadPath: string;
  iconPath?: string;
}

export interface OpenHandlers {
  onReadyToShow(): void;
  onDidFinishLoad(): void;
  onBlur(): void;
}

export type IslandSurface = ReturnType<typeof createIslandSurface>;

export function createIslandBrowserWindow(options: WindowFactoryOptions): BrowserWindow {
  const windowOptions: BrowserWindowConstructorOptions = {
    width: options.width,
    height: options.height,
    ...options.position,
    show: false,
    frame: false,
    transparent: !options.opaqueWindow,
    resizable: false,
    fullscreenable: false,
    maximizable: false,
    minimizable: false,
    icon: options.iconPath,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    backgroundColor: options.opaqueWindow ? "#05070c" : "#00000000",
    paintWhenInitiallyHidden: true,
    webPreferences: {
      preload: options.preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false
    }
  };
  const win = new BrowserWindow(windowOptions);

  win.setAlwaysOnTop(true, "screen-saver");
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.setMenuBarVisibility(false);
  // Acrylic blur-behind stays off: on a transparent DirectComposition window
  // the OS acrylic fills the whole 540x360 stage (setShape only clips hit
  // testing), so it would blur the desktop around the island.
  return win;
}

export function createIslandSurface(spec: SurfaceSpec, deps: SurfaceDeps) {
  const { logStartup } = deps;
  const prefix = spec.logPrefix;
  let win: BrowserWindow | undefined;
  let mode: IslandMode = "idle";
  let windowHeight = MIN_ANIMATION_WINDOW_HEIGHT;
  let stageWidth: number = STAGE_SIZE.width;
  let rendererReady = false;
  let interacting = false;

  function alive(): boolean {
    return Boolean(win && !win.isDestroyed());
  }

  function liveWindow(): BrowserWindow | undefined {
    return win && !win.isDestroyed() ? win : undefined;
  }

  function canSend(): boolean {
    return alive() && rendererReady;
  }

  function send(channel: string, payload: unknown) {
    if (canSend()) {
      win!.webContents.send(channel, payload);
    }
  }

  function getCursorPoint(): Point {
    return deps.screen.getCursorScreenPoint();
  }

  function getNearestDisplay(point = getCursorPoint()): Display {
    return deps.screen.getDisplayNearestPoint(point) || deps.screen.getPrimaryDisplay();
  }

  // Where the stage goes for a window of this height on the display under the
  // cursor; also fixes the stage width for that display.
  function stagePosition(height = windowHeight, shouldLog = true): Point {
    const point = getCursorPoint();
    const display = getNearestDisplay(point);
    const metrics = spec.stageMetrics(display, height);
    stageWidth = metrics.stageWidth;

    if (shouldLog) {
      logStartup(`${prefix}stage-position`, {
        cursor: point,
        bounds: display.bounds,
        workArea: display.workArea,
        ...spec.stageLogDetails?.(),
        windowHeight: height,
        stageWidth,
        position: metrics.position
      });
    }

    return metrics.position;
  }

  function resolvePosition(position: Point): Point {
    return spec.resolvePosition ? spec.resolvePosition(position) : position;
  }

  function localRect(forMode: IslandMode = mode, paddingX = 0, paddingY = paddingX): Rect {
    return spec.localRect({ mode: forMode, stageWidth, windowHeight, paddingX, paddingY });
  }

  function screenRect(forMode: IslandMode = mode, paddingX = 0, paddingY = paddingX): Rect {
    const current = liveWindow();
    if (!current) {
      return { x: 0, y: 0, width: 0, height: 0 };
    }

    const bounds = current.getBounds();
    const local = localRect(forMode, paddingX, paddingY);
    return {
      x: Math.round(bounds.x + local.x),
      y: Math.round(bounds.y + local.y),
      width: local.width,
      height: local.height
    };
  }

  function isPointerInsideCard(padding = 0): boolean {
    return alive() && pointInRect(getCursorPoint(), screenRect(mode, padding, padding));
  }

  const hitTarget = createHitTargetManager({
    nativeHitShape: NATIVE_HIT_SHAPE,
    nativeHitShapePadding: NATIVE_HIT_SHAPE_PADDING,
    collapseHoldMs: COLLAPSE_HIT_AREA_HOLD_MS,
    getWindow: liveWindow,
    getCurrentMode: () => mode,
    getLocalRect: localRect,
    getScreenRect: screenRect,
    getModeArea,
    getCursorPoint,
    pointInRect
  });

  const pointer = createPointerWindowController({
    nativeHitShape: NATIVE_HIT_SHAPE,
    hoverDetection: HOVER_DETECTION,
    raiseIntervalMs: RAISE_ON_POINTER_INTERVAL_MS,
    getWindow: liveWindow,
    getTaskbarVisible: deps.getTaskbarVisible,
    getRendererReady: () => rendererReady,
    getRendererInteracting: () => interacting,
    isPointerInsideMouseTarget: hitTarget.isPointerInsideMouseTarget
  });

  const hover = spec.createHover({
    hoverDetection: HOVER_DETECTION,
    getCurrentMode: () => mode,
    isPointerInsideCard,
    requestIslandMode: (next) => requestMode(next),
    updateMousePassthrough: () => pointer.updateMousePassthrough()
  });

  function raiseForPointer(force = false) {
    pointer.raiseForPointer(force);
  }

  function normalizeStageHeight(height: number) {
    return Math.round(Math.min(STAGE_SIZE.height, Math.max(MIN_ANIMATION_WINDOW_HEIGHT, Number(height) || MIN_ANIMATION_WINDOW_HEIGHT)));
  }

  function applyBounds(height = windowHeight) {
    const current = liveWindow();
    if (!current) {
      return;
    }

    const nextHeight = normalizeStageHeight(height);
    const position = resolvePosition(stagePosition(nextHeight));
    const bounds = current.getBounds();
    windowHeight = nextHeight;

    if (bounds.x !== position.x || bounds.y !== position.y || bounds.width !== stageWidth || bounds.height !== nextHeight) {
      current.setBounds({ ...position, width: stageWidth, height: nextHeight });
    }

    hitTarget.updateNativeHitShape();
    raiseForPointer(true);
  }

  // A growing mode resizes the stage before the renderer animates; a shrinking
  // one keeps the larger stage (the renderer animates inside it) and only
  // updates the hit shape.
  function scheduleBoundsForMode(previousMode: IslandMode, nextMode: IslandMode) {
    const previousHeight = Math.max(windowHeight, getWindowHeightForMode(previousMode));
    const nextHeight = getWindowHeightForMode(nextMode);

    if (nextHeight === windowHeight) {
      hitTarget.updateNativeHitShape();
      raiseForPointer(true);
      return;
    }

    if (nextHeight >= previousHeight) {
      applyBounds(nextHeight);
      return;
    }

    hitTarget.updateNativeHitShape();
    raiseForPointer(true);
  }

  // Display, layout or taskbar changed: move the stage, then re-apply the mode.
  function reposition() {
    const current = liveWindow();
    if (!current) {
      return;
    }

    const position = resolvePosition(stagePosition());
    current.setBounds({ ...position, width: stageWidth, height: windowHeight });
    hitTarget.updateNativeHitShape();
    resize(mode);
  }

  function applyMode(nextMode: unknown): IslandMode {
    if (!alive()) {
      return mode;
    }

    const previousMode = mode;
    mode = spec.normalizeMode(nextMode);
    hitTarget.armCollapseHitHold(previousMode, mode);
    scheduleBoundsForMode(previousMode, mode);
    pointer.updateMousePassthrough(true);
    if (previousMode !== mode) {
      spec.onModeChanged?.(previousMode, mode);
    }
    return mode;
  }

  // A mode change reported by the renderer (or re-applied after a move). The
  // hover loop gets to react at once even while it is in its slow rate.
  function resize(nextMode: unknown): IslandMode {
    const resolved = applyMode(nextMode);
    hover.wake();
    return resolved;
  }

  // A mode change decided in the main process: apply it, then tell the renderer.
  function requestMode(nextMode: unknown) {
    if (!canSend()) {
      return;
    }

    const resolved = applyMode(nextMode);
    hover.clearTimers();
    setTimeout(() => send(IPC_CHANNELS.setMode, resolved), 16);
  }

  // Collapse without animating (the window is about to be shown again).
  function resetToIdle() {
    mode = "idle";
    hitTarget.resetHold();
    windowHeight = getWindowHeightForMode("idle");
    send(IPC_CHANNELS.setMode, "idle");
  }

  function setInteracting(value: unknown): boolean {
    interacting = Boolean(value);
    if (interacting && spec.clearHoverWhileInteracting) {
      hover.clearTimers();
    }
    pointer.updateMousePassthrough(true);
    return interacting;
  }

  function ownsSender(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
    return alive() && event.sender === win!.webContents;
  }

  function stopHover() {
    hover.stop();
    hitTarget.clearShapeRefreshTimer();
  }

  function restoreHitState() {
    hitTarget.updateNativeHitShape();
    pointer.updateMousePassthrough(true);
  }

  function registerLifecycle(current: BrowserWindow, handlers: OpenHandlers) {
    current.once("ready-to-show", () => {
      if (current.isDestroyed()) {
        return;
      }
      logStartup(`${prefix}ready-to-show`, current.getBounds());
      handlers.onReadyToShow();
    });

    current.webContents.once("did-finish-load", () => {
      logStartup(`${prefix}did-finish-load`);
      handlers.onDidFinishLoad();
    });

    current.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL) => {
      logStartup(`${prefix}did-fail-load`, { errorCode, errorDescription, validatedURL });
    });

    current.webContents.on("render-process-gone", (_event, details) => {
      logStartup(`${prefix}render-process-gone`, details);
    });

    current.webContents.on("console-message", (details) => {
      logStartup(`${prefix}renderer-console`, {
        level: details.level,
        message: details.message,
        line: details.lineNumber,
        sourceId: details.sourceId
      });
    });

    current.on("show", () => {
      if (!current.isDestroyed()) {
        logStartup(`${prefix}window-show`, current.getBounds());
      }
    });

    current.on("hide", () => {
      logStartup(`${prefix}window-hide`);
    });

    current.on("closed", () => {
      logStartup(`${prefix}window-closed`);
      if (win === current) {
        win = undefined;
        rendererReady = false;
        stopHover();
      }
    });

    current.on("blur", () => handlers.onBlur());
  }

  // Creates the BrowserWindow at `position` with the current height and stage
  // width, and loads the renderer. The window shows itself from the handlers.
  function open(position: Point, handlers: OpenHandlers): BrowserWindow {
    rendererReady = false;
    interacting = false;
    hitTarget.resetHold();
    pointer.resetForNewWindow();

    const current = deps.createBrowserWindow({
      width: stageWidth,
      height: windowHeight,
      position,
      opaqueWindow: deps.opaqueWindow,
      preloadPath: deps.preloadPath,
      iconPath: deps.iconPath
    });
    win = current;
    hitTarget.updateNativeHitShape();
    pointer.setMousePassthrough(true);
    registerLifecycle(current, handlers);
    deps.loadRendererEntry(current, spec.page, spec.rendererLabel, { getDevServerUrl: deps.getDevServerUrl, logStartup });
    return current;
  }

  return {
    get window() {
      return liveWindow();
    },
    get mode() {
      return mode;
    },
    set mode(value: IslandMode) {
      mode = value;
    },
    get windowHeight() {
      return windowHeight;
    },
    set windowHeight(value: number) {
      windowHeight = value;
    },
    get rendererReady() {
      return rendererReady;
    },
    set rendererReady(value: boolean) {
      rendererReady = value;
    },
    alive,
    canSend,
    getCursorPoint,
    getNearestDisplay,
    isPointerInsideCard,
    open,
    ownsSender,
    raiseForPointer,
    reposition,
    requestMode,
    resetToIdle,
    resize,
    restoreHitState,
    send,
    setInteracting,
    stagePosition,
    startHover: () => hover.start(),
    stopHover,
    wakeHover: () => hover.wake()
  };
}
