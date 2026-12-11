// Pointer interaction for one island window: the hover loop that opens and
// collapses the island, the native hit shape (Windows setShape) with a short
// "hold" of the previous, larger shape while a card collapses, and mouse
// passthrough / raise-on-pointer.
import type { HoverDetection, IslandMode } from "./config";
import type { Point, Rect } from "./layout";

// Modes in which the main hover loop does nothing but keep the hit state fresh:
// they are dismissed by their own timers or by clicks, not by pointer exit.
const PASSIVE_MAIN_MODES = new Set<IslandMode>(["privacy", "privacy-expanded", "clipboard-prompt", "keyboard-lock"]);

type Timer = ReturnType<typeof setTimeout>;

export interface HoverController {
  start(): boolean;
  stop(): void;
  wake(): void;
  clearTimers(): void;
}

// Runs `tick` on a timer whose rate follows `isEngaged()`: the fast hover rate
// while the pointer is near the island or a mode still needs to close, and a slow
// rate otherwise. The slow rate keeps covered-window raising and missed pointer
// events working at ~2 wakeups/s instead of ~31. wake() runs a tick right away
// (pointer activity reported by the renderer, or a mode change).
export function createAdaptiveLoop(hoverDetection: HoverDetection, tick: () => void, isEngaged: () => boolean) {
  const fastInterval = hoverDetection.pollInterval;
  const idleInterval = Number.isFinite(hoverDetection.idlePollInterval) ? hoverDetection.idlePollInterval! : fastInterval;
  let running = false;
  let timer: Timer | undefined;

  function schedule(delay: number) {
    clearTimeout(timer);
    timer = setTimeout(run, delay);
  }

  function run() {
    timer = undefined;
    if (!running) {
      return;
    }

    tick();

    if (running) {
      schedule(isEngaged() ? fastInterval : idleInterval);
    }
  }

  return {
    start() {
      if (running) {
        return false;
      }
      running = true;
      schedule(fastInterval);
      return true;
    },
    stop() {
      running = false;
      clearTimeout(timer);
      timer = undefined;
    },
    wake() {
      if (running) {
        schedule(0);
      }
    }
  };
}

interface HoverOptions {
  hoverDetection: HoverDetection;
  getCurrentMode?: () => IslandMode;
  isPointerInsideCard?: (padding: number) => boolean;
  requestIslandMode?: (mode: IslandMode) => void;
  updateMousePassthrough?: () => void;
}

function isPointerNear(options: HoverOptions, hoverDetection: HoverDetection) {
  const nearPadding = Number.isFinite(hoverDetection.nearPadding) ? hoverDetection.nearPadding! : hoverDetection.exitPadding;
  return Boolean(options.isPointerInsideCard?.(nearPadding));
}

// Main island: pointer over the idle capsule opens "peek" after openDelay;
// leaving the exit area collapses to idle (or privacy) after closeDelay.
export function createMainHoverController(options: HoverOptions & { isPrivacyActive?: () => boolean }): HoverController {
  const hoverDetection = options.hoverDetection;
  let openTimer: Timer | undefined;
  let closeTimer: Timer | undefined;

  function clearOpenTimer() {
    if (openTimer) {
      clearTimeout(openTimer);
      openTimer = undefined;
    }
  }

  function clearCloseTimer() {
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = undefined;
    }
  }

  function clearTimers() {
    clearOpenTimer();
    clearCloseTimer();
  }

  function getCollapseMode(): IslandMode {
    return options.isPrivacyActive?.() ? "privacy" : "idle";
  }

  function isEngaged() {
    const currentMode = options.getCurrentMode?.() || "idle";
    const settled = PASSIVE_MAIN_MODES.has(currentMode) || currentMode === getCollapseMode();
    return Boolean(openTimer || closeTimer) || !settled || isPointerNear(options, hoverDetection);
  }

  function tick() {
    options.updateMousePassthrough?.();
    const currentMode = options.getCurrentMode?.() || "idle";

    if (PASSIVE_MAIN_MODES.has(currentMode)) {
      clearTimers();
      return;
    }

    const insideCard = Boolean(options.isPointerInsideCard?.(hoverDetection.enterPadding));
    const insideExitArea = Boolean(options.isPointerInsideCard?.(hoverDetection.exitPadding));

    if (insideExitArea) {
      clearCloseTimer();
    }

    if (!options.isPrivacyActive?.() && insideCard && currentMode === "idle" && !openTimer) {
      openTimer = setTimeout(() => {
        openTimer = undefined;

        if (
          !options.isPrivacyActive?.() &&
          options.getCurrentMode?.() === "idle" &&
          options.isPointerInsideCard?.(hoverDetection.enterPadding)
        ) {
          options.requestIslandMode?.("peek");
        }
      }, hoverDetection.openDelay);
    }

    if (insideExitArea) {
      return;
    }

    clearOpenTimer();

    const collapseMode = getCollapseMode();
    if (currentMode !== collapseMode && currentMode !== "clipboard-prompt" && !closeTimer) {
      closeTimer = setTimeout(() => {
        closeTimer = undefined;

        if (options.getCurrentMode?.() !== collapseMode && !options.isPointerInsideCard?.(hoverDetection.exitPadding)) {
          options.requestIslandMode?.(collapseMode);
        }
      }, hoverDetection.closeDelay);
    }
  }

  const loop = createAdaptiveLoop(hoverDetection, tick, isEngaged);

  return {
    clearTimers,
    start: loop.start,
    stop() {
      loop.stop();
      clearTimers();
    },
    wake: loop.wake
  };
}

// System monitor capsule: the renderer opens it (pointerenter/click); the loop
// only collapses it to idle once the pointer has left.
export function createSystemHoverController(options: HoverOptions): HoverController {
  const hoverDetection = options.hoverDetection;
  let closeTimer: Timer | undefined;

  function clearCloseTimer() {
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = undefined;
    }
  }

  function isEngaged() {
    const currentMode = options.getCurrentMode?.() || "idle";
    return Boolean(closeTimer) || currentMode !== "idle" || isPointerNear(options, hoverDetection);
  }

  function tick() {
    options.updateMousePassthrough?.();

    const insideExitArea = Boolean(options.isPointerInsideCard?.(hoverDetection.exitPadding));
    if (insideExitArea) {
      clearCloseTimer();
      return;
    }

    const currentMode = options.getCurrentMode?.() || "idle";
    if (currentMode !== "idle" && !closeTimer) {
      closeTimer = setTimeout(
        () => {
          closeTimer = undefined;

          if (options.getCurrentMode?.() !== "idle" && !options.isPointerInsideCard?.(hoverDetection.exitPadding)) {
            options.requestIslandMode?.("idle");
          }
        },
        currentMode === "expanded" ? 220 : hoverDetection.closeDelay
      );
    }
  }

  const loop = createAdaptiveLoop(hoverDetection, tick, isEngaged);

  return {
    clearTimers: clearCloseTimer,
    start: loop.start,
    stop() {
      loop.stop();
      clearCloseTimer();
    },
    wake: loop.wake
  };
}

export interface PointerWindow {
  isDestroyed(): boolean;
  setShape?(rects: Rect[]): void;
  setIgnoreMouseEvents(ignore: boolean, options?: { forward?: boolean }): void;
  setAlwaysOnTop(flag: boolean, level?: "screen-saver"): void;
  moveTop(): void;
}

interface HitTargetOptions {
  nativeHitShape: boolean;
  nativeHitShapePadding: number;
  collapseHoldMs: number;
  getWindow: () => PointerWindow | undefined;
  getCurrentMode: () => IslandMode;
  getLocalRect: (mode: IslandMode, paddingX: number, paddingY: number) => Rect;
  getScreenRect: (mode: IslandMode, paddingX: number, paddingY: number) => Rect;
  getModeArea: (mode: IslandMode) => number;
  getCursorPoint: () => Point;
  pointInRect: (point: Point, rect: Rect) => boolean;
}

// Which part of the transparent stage takes the pointer. After a card collapses
// its old area keeps taking the pointer for collapseHoldMs, so a pointer that is
// still there does not fall through to the window below mid-animation.
export function createHitTargetManager(options: HitTargetOptions) {
  let holdMode: IslandMode | "" = "";
  let holdUntil = 0;
  let shapeRefreshTimer: Timer | undefined;

  function clearExpiredHold(now = Date.now()) {
    if (holdUntil && now >= holdUntil) {
      holdMode = "";
      holdUntil = 0;
    }
  }

  function clearShapeRefreshTimer() {
    if (shapeRefreshTimer) {
      clearTimeout(shapeRefreshTimer);
      shapeRefreshTimer = undefined;
    }
  }

  function resetHold() {
    holdMode = "";
    holdUntil = 0;
    clearShapeRefreshTimer();
  }

  function updateNativeHitShape() {
    const win = options.getWindow();
    if (!options.nativeHitShape || !win || win.isDestroyed() || typeof win.setShape !== "function") {
      return;
    }

    const now = Date.now();
    clearExpiredHold(now);
    const padding = options.nativeHitShapePadding;
    const rects = [options.getLocalRect(options.getCurrentMode(), padding, padding)];

    if (holdMode && holdUntil > now) {
      rects.push(options.getLocalRect(holdMode, padding, padding));
    }

    win.setShape(rects);

    clearShapeRefreshTimer();
    if (holdMode && holdUntil > now) {
      shapeRefreshTimer = setTimeout(() => {
        shapeRefreshTimer = undefined;
        clearExpiredHold();
        updateNativeHitShape();
      }, holdUntil - now + 16);
    }
  }

  function armCollapseHitHold(previousMode: IslandMode, nextMode: IslandMode) {
    if (previousMode === nextMode) {
      return;
    }

    if (options.getModeArea(previousMode) <= options.getModeArea(nextMode)) {
      resetHold();
      return;
    }

    holdMode = previousMode;
    holdUntil = Date.now() + options.collapseHoldMs;
  }

  function isPointerInsideMouseTarget(padding = 0) {
    const win = options.getWindow();
    if (!win || win.isDestroyed()) {
      return false;
    }

    const now = Date.now();
    const point = options.getCursorPoint();

    if (options.pointInRect(point, options.getScreenRect(options.getCurrentMode(), padding, padding))) {
      return true;
    }

    clearExpiredHold(now);
    return Boolean(
      holdMode && holdUntil > now && options.pointInRect(point, options.getScreenRect(holdMode, padding, padding))
    );
  }

  return {
    armCollapseHitHold,
    clearShapeRefreshTimer,
    isPointerInsideMouseTarget,
    resetHold,
    updateNativeHitShape
  };
}

interface PointerControllerOptions {
  nativeHitShape: boolean;
  hoverDetection: HoverDetection;
  raiseIntervalMs: number;
  getWindow: () => PointerWindow | undefined;
  getTaskbarVisible: () => boolean;
  getRendererReady: () => boolean;
  getRendererInteracting: () => boolean;
  isPointerInsideMouseTarget: (padding: number) => boolean;
}

// Mouse passthrough and z-order. With a native hit shape (Windows) the shape
// itself decides what takes the pointer; otherwise the window ignores the mouse
// whenever the pointer is outside the island.
export function createPointerWindowController(options: PointerControllerOptions) {
  let mouseEventsIgnored = false;
  let lastPassthroughCheck = 0;
  let lastPointerRaiseAt = 0;

  function setMousePassthrough(ignored: boolean) {
    const win = options.getWindow();
    if (!win || win.isDestroyed() || mouseEventsIgnored === ignored) {
      return;
    }

    win.setIgnoreMouseEvents(ignored, { forward: true });
    mouseEventsIgnored = ignored;
  }

  function raiseForPointer(force = false) {
    const win = options.getWindow();
    if (!win || win.isDestroyed() || !options.getTaskbarVisible()) {
      return;
    }

    const now = Date.now();
    if (!force && now - lastPointerRaiseAt < options.raiseIntervalMs) {
      return;
    }

    lastPointerRaiseAt = now;
    win.setAlwaysOnTop(true, "screen-saver");
    win.moveTop();
  }

  function updateMousePassthrough(force = false) {
    const { hoverDetection } = options;
    if (options.nativeHitShape) {
      if (options.getRendererReady() && options.isPointerInsideMouseTarget(hoverDetection.mousePadding)) {
        raiseForPointer(force);
      }
      setMousePassthrough(!options.getRendererReady());
      return;
    }

    const now = Date.now();
    if (!force && now - lastPassthroughCheck < hoverDetection.pollInterval) {
      return;
    }
    lastPassthroughCheck = now;

    if (!options.getRendererReady()) {
      setMousePassthrough(true);
      return;
    }

    if (options.getRendererInteracting()) {
      setMousePassthrough(false);
      return;
    }

    setMousePassthrough(!options.isPointerInsideMouseTarget(hoverDetection.mousePadding));
  }

  // A new BrowserWindow takes mouse events until told otherwise.
  function resetForNewWindow() {
    mouseEventsIgnored = false;
    lastPassthroughCheck = 0;
  }

  return {
    raiseForPointer,
    resetForNewWindow,
    setMousePassthrough,
    updateMousePassthrough
  };
}
