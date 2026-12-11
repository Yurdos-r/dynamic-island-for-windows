// Showing and hiding the island windows.
//
// Opacity fades were removed in 0.1.6: on Windows transparent layered windows
// they could leave the island invisible while its hit area stayed active. The
// main window is shown and hidden directly; the system window is never hidden
// at all but parked off-screen (see createSystemWindowVisibilityManager).

interface ShowableWindow {
  isDestroyed(): boolean;
  isVisible(): boolean;
  show(): void;
  hide(): void;
}

export function hideWindow(win: ShowableWindow | undefined) {
  if (!win || win.isDestroyed() || !win.isVisible()) {
    return;
  }

  win.hide();
}

export function showWindow(win: ShowableWindow | undefined, raise?: (force: boolean) => void, onShown?: () => void) {
  if (!win || win.isDestroyed()) {
    return;
  }

  if (!win.isVisible()) {
    win.show();
  }
  raise?.(true);
  onShown?.();
}

const SYSTEM_PARK_Y_OFFSET = 10000;

interface ParkableWindow {
  isDestroyed(): boolean;
  getBounds?(): unknown;
  getOpacity?(): number;
  isVisible?(): boolean;
  showInactive?(): void;
  show(): void;
}

export interface SystemWindowVisibilityOptions {
  getWindow?: () => ParkableWindow | undefined;
  isRendererReady?: () => boolean;
  logStartup?: (event: string, details?: unknown) => void;
  collapseToIdle?: () => void;
  reposition?: () => void;
  raise?: (force: boolean) => void;
  restoreHitState?: () => void;
}

export type SystemWindowVisibility = ReturnType<typeof createSystemWindowVisibilityManager>;

// Keeps the transparent system window shown at opacity 1. On Windows layered
// windows, hide() can drop native hit testing, and setOpacity(0) can leave DWM
// with no recomposited pixels after returning to opacity 1 under software
// rendering. Parking it off-screen avoids both failure modes.
export function createSystemWindowVisibilityManager(options: SystemWindowVisibilityOptions = {}) {
  let parked = false;

  const getWindow = options.getWindow || (() => undefined);
  const isRendererReady = options.isRendererReady || (() => false);
  const logStartup = options.logStartup || (() => {});
  const collapseToIdle = options.collapseToIdle || (() => {});
  const reposition = options.reposition || (() => {});
  const raise = options.raise || (() => {});
  const restoreHitState = options.restoreHitState || (() => {});

  function getWindowState(win: ParkableWindow | undefined) {
    if (!win || win.isDestroyed()) {
      return { available: false };
    }

    return {
      available: true,
      bounds: typeof win.getBounds === "function" ? win.getBounds() : undefined,
      opacity: typeof win.getOpacity === "function" ? win.getOpacity() : undefined,
      visible: typeof win.isVisible === "function" ? win.isVisible() : undefined
    };
  }

  function forceShow(win: ParkableWindow) {
    if (typeof win.isVisible === "function" && win.isVisible()) {
      return;
    }

    // showInactive: the ambient capsule must never steal focus.
    if (typeof win.showInactive === "function") {
      win.showInactive();
      return;
    }

    win.show();
  }

  function resolveY(y: number) {
    return parked ? y + SYSTEM_PARK_Y_OFFSET : y;
  }

  function unpark() {
    parked = false;
  }

  function parkWithoutFade() {
    parked = true;
    reposition();
    const systemWindow = getWindow();
    if (systemWindow && !systemWindow.isDestroyed()) {
      logStartup("system-window-park", getWindowState(systemWindow));
    }
  }

  function show() {
    unpark();
    collapseToIdle();
    reposition();
    const systemWindow = getWindow();
    if (!systemWindow || systemWindow.isDestroyed()) {
      return;
    }

    logStartup("system-window-restore", {
      rendererReady: isRendererReady(),
      before: getWindowState(systemWindow)
    });
    forceShow(systemWindow);
    raise(true);
    restoreHitState();
    logStartup("system-window-restored", getWindowState(systemWindow));
  }

  function hide() {
    collapseToIdle();
    parkWithoutFade();
  }

  return {
    hide,
    isParked: () => parked,
    parkWithoutFade,
    resolveY,
    show,
    unpark
  };
}
