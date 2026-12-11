// Pure layout: where each stage window goes on a display, where the island sits
// inside it, and the layout/taskbar policy that decides which windows exist and
// show. No Electron calls here, so all of it is unit-tested.
import { IPC_CHANNELS } from "../../shared/contracts";
import {
  ISLAND_SIZES,
  MIN_ANIMATION_WINDOW_HEIGHT,
  STAGE_SIZE,
  TASKBAR_AVOID_GAP,
  TASKBAR_AVOID_MIN_SCALE,
  VALID_ISLAND_MODES,
  VALID_LAYOUTS,
  type IslandLayout,
  type IslandMode
} from "./config";

export interface Point {
  x: number;
  y: number;
}

export interface Rect extends Point {
  width: number;
  height: number;
}

export interface DisplayLike {
  bounds: Rect;
  workArea?: Rect;
}

export function coerceIslandMode(mode: unknown): IslandMode {
  return typeof mode === "string" && VALID_ISLAND_MODES.has(mode) ? (mode as IslandMode) : "idle";
}

export function resolveModeForMediaState(
  mode: unknown,
  { mediaActive = false, privacyActive = false }: { mediaActive?: boolean; privacyActive?: boolean } = {}
): IslandMode {
  const nextMode = coerceIslandMode(mode);

  if (
    nextMode === "clipboard" ||
    nextMode === "clipboard-prompt" ||
    nextMode === "keyboard-lock" ||
    nextMode === "system" ||
    nextMode === "agents"
  ) {
    return nextMode;
  }

  return mediaActive ||
    privacyActive ||
    nextMode === "idle" ||
    nextMode === "peek" ||
    nextMode === "settings" ||
    nextMode === "privacy" ||
    nextMode === "privacy-expanded"
    ? nextMode
    : "idle";
}

function getWorkArea(display: DisplayLike): Rect {
  return display.workArea || display.bounds;
}

export function getMainStageMetrics({
  display,
  layout,
  windowHeight
}: {
  display: DisplayLike;
  layout: string;
  windowHeight: number;
}): { position: Point; stageWidth: number } {
  const workArea = getWorkArea(display);
  const horizontalArea = layout === "top-center" ? display.bounds : workArea;
  const widestMode = Math.max(ISLAND_SIZES.expanded.width, ISLAND_SIZES.clipboard.width, ISLAND_SIZES.settings.width);
  const desiredStageWidth = widestMode + STAGE_SIZE.islandLeft * 2 + 8;
  const stageWidth = Math.min(
    horizontalArea.width - STAGE_SIZE.left * 2,
    Math.max(ISLAND_SIZES.idle.width + 4, desiredStageWidth)
  );
  const boundsBottom = display.bounds.y + display.bounds.height;
  const position =
    layout === "top-center"
      ? {
          x: Math.round(horizontalArea.x + (horizontalArea.width - stageWidth) / 2),
          y: Math.round(display.bounds.y + STAGE_SIZE.top - STAGE_SIZE.islandTop)
        }
      : {
          x: Math.round(horizontalArea.x + STAGE_SIZE.left - STAGE_SIZE.islandLeft),
          y: Math.round(boundsBottom - windowHeight - STAGE_SIZE.bottom + STAGE_SIZE.islandBottom)
        };

  return { position, stageWidth };
}

export function getSystemStageMetrics({
  display,
  windowHeight
}: {
  display: DisplayLike;
  windowHeight: number;
}): { position: Point; systemStageWidth: number } {
  const workArea = getWorkArea(display);
  const widestMode = Math.max(ISLAND_SIZES.expanded.width, ISLAND_SIZES.hover.width, ISLAND_SIZES.idle.width);
  const desiredStageWidth = widestMode + STAGE_SIZE.islandLeft * 2 + 8;
  const systemStageWidth = Math.min(
    workArea.width - STAGE_SIZE.left * 2,
    Math.max(ISLAND_SIZES.idle.width + 4, desiredStageWidth)
  );
  const workAreaRight = workArea.x + workArea.width;
  const boundsBottom = display.bounds.y + display.bounds.height;

  return {
    position: {
      x: Math.round(workAreaRight - STAGE_SIZE.left - systemStageWidth + STAGE_SIZE.islandLeft),
      y: Math.round(boundsBottom - windowHeight - STAGE_SIZE.bottom + STAGE_SIZE.islandBottom)
    },
    systemStageWidth
  };
}

export function pointInRect(point: Point, rect: Rect): boolean {
  return point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height;
}

function clampRect(rect: Rect, { widthLimit, heightLimit }: { widthLimit: number; heightLimit: number }): Rect {
  const x = Math.max(0, Math.floor(rect.x));
  const y = Math.max(0, Math.floor(rect.y));
  const right = Math.min(widthLimit, Math.ceil(rect.x + rect.width));
  const bottom = Math.min(heightLimit, Math.ceil(rect.y + rect.height));

  return {
    x,
    y,
    width: Math.max(1, right - x),
    height: Math.max(1, bottom - y)
  };
}

export interface LocalRectInput {
  mode: unknown;
  stageWidth: number;
  windowHeight: number;
  paddingX?: number;
  paddingY?: number;
}

export function getMainIslandLocalRect({
  mode,
  layout,
  stageWidth,
  windowHeight,
  paddingX = 0,
  paddingY = paddingX
}: LocalRectInput & { layout: string }): Rect {
  const size = ISLAND_SIZES[coerceIslandMode(mode)];

  if (layout === "top-center") {
    const width = size.width;
    return clampRect(
      {
        x: (stageWidth - width) / 2 - paddingX,
        y: STAGE_SIZE.islandTop - paddingY,
        width: width + paddingX * 2,
        height: size.height + paddingY * 2
      },
      { widthLimit: stageWidth, heightLimit: windowHeight }
    );
  }

  const width = Math.max(ISLAND_SIZES.idle.width, stageWidth - STAGE_SIZE.islandLeft * 2);
  return clampRect(
    {
      x: STAGE_SIZE.islandLeft - paddingX,
      y: windowHeight - size.height - STAGE_SIZE.islandBottom - paddingY,
      width: width + paddingX * 2,
      height: size.height + paddingY * 2
    },
    { widthLimit: stageWidth, heightLimit: windowHeight }
  );
}

export function getSystemIslandLocalRect({
  mode,
  stageWidth,
  windowHeight,
  paddingX = 0,
  paddingY = paddingX
}: LocalRectInput): Rect {
  const size = ISLAND_SIZES[coerceIslandMode(mode)];

  return clampRect(
    {
      x: stageWidth - STAGE_SIZE.islandLeft - size.width - paddingX,
      y: windowHeight - size.height - STAGE_SIZE.islandBottom - paddingY,
      width: size.width + paddingX * 2,
      height: size.height + paddingY * 2
    },
    { widthLimit: stageWidth, heightLimit: windowHeight }
  );
}

export function getWindowHeightForMode(mode: unknown): number {
  const size = ISLAND_SIZES[coerceIslandMode(mode)];
  return Math.min(STAGE_SIZE.height, Math.max(MIN_ANIMATION_WINDOW_HEIGHT, size.height + STAGE_SIZE.islandBottom * 2));
}

export function getModeArea(mode: unknown): number {
  const size = ISLAND_SIZES[coerceIslandMode(mode)];
  return size.width * size.height;
}

// Classic layout: shrink the bottom-left capsule when the centered taskbar
// icons grow toward it.
export function computeAvoidScale({
  layout,
  taskbarIconLeft,
  display,
  currentMode
}: {
  layout: string;
  taskbarIconLeft: number;
  display: DisplayLike;
  currentMode: unknown;
}): number {
  if (layout === "top-center" || !(taskbarIconLeft > 0)) {
    return 1;
  }

  const naturalWidth = ISLAND_SIZES[coerceIslandMode(currentMode)].width;
  const capsuleLeft = display.bounds.x + STAGE_SIZE.left;
  const capsuleRightWanted = capsuleLeft + naturalWidth + TASKBAR_AVOID_GAP;
  if (capsuleRightWanted <= taskbarIconLeft) {
    return 1;
  }

  const availableWidth = taskbarIconLeft - capsuleLeft - TASKBAR_AVOID_GAP;
  const scale = availableWidth / naturalWidth;
  return Math.max(TASKBAR_AVOID_MIN_SCALE, Math.min(1, scale));
}

// ------------------------------------------------------------ layout policy

export interface UiSettings {
  layout: IslandLayout;
  systemMonitorEnabled: boolean;
  keyboardLockHintsEnabled: boolean;
}

interface WindowLike {
  isDestroyed(): boolean;
  webContents: { send(channel: string, ...args: unknown[]): void };
}

export interface LayoutTaskbarPolicyOptions {
  validLayouts?: ReadonlySet<string>;
  getLayout?: () => IslandLayout;
  setLayoutValue?: (value: IslandLayout) => void;
  getSystemMonitorEnabled?: () => boolean;
  setSystemMonitorEnabledValue?: (value: boolean) => void;
  getKeyboardLockHintsEnabled?: () => boolean;
  setKeyboardLockHintsEnabledValue?: (value: boolean) => void;
  getTaskbarVisible?: () => boolean;
  setTaskbarVisibleValue?: (value: boolean) => void;
  getMainWindow?: () => WindowLike | undefined;
  getSystemWindow?: () => WindowLike | undefined;
  isRendererReady?: () => boolean;
  isSystemRendererReady?: () => boolean;
  logStartup?: (event: string, details?: unknown) => void;
  writeUiSettings?: (patch: Partial<UiSettings>) => void;
  repositionMainWindow?: () => void;
  showMainWindow?: (win: WindowLike) => void;
  hideMainWindow?: (win: WindowLike) => void;
  showSystemWindow?: () => void;
  hideSystemWindow?: () => void;
  createSystemWindow?: () => void;
  closeSystemWindow?: () => void;
  sendAvoidScale?: () => void;
  syncSystemMonitorRunning?: () => void;
}

const noop = () => {};

export function createLayoutTaskbarPolicy(options: LayoutTaskbarPolicyOptions = {}) {
  const validLayouts = options.validLayouts || VALID_LAYOUTS;
  const getLayout = options.getLayout || (() => "top-center" as IslandLayout);
  const setLayoutValue = options.setLayoutValue || noop;
  const getSystemMonitorEnabled = options.getSystemMonitorEnabled || (() => true);
  const setSystemMonitorEnabledValue = options.setSystemMonitorEnabledValue || noop;
  const getKeyboardLockHintsEnabled = options.getKeyboardLockHintsEnabled || (() => true);
  const setKeyboardLockHintsEnabledValue = options.setKeyboardLockHintsEnabledValue || noop;
  const getTaskbarVisible = options.getTaskbarVisible || (() => true);
  const setTaskbarVisibleValue = options.setTaskbarVisibleValue || noop;
  const getMainWindow = options.getMainWindow || (() => undefined);
  const getSystemWindow = options.getSystemWindow || (() => undefined);
  const isRendererReady = options.isRendererReady || (() => false);
  const isSystemRendererReady = options.isSystemRendererReady || (() => false);
  const logStartup = options.logStartup || noop;
  const writeUiSettings = options.writeUiSettings || noop;
  const repositionMainWindow = options.repositionMainWindow || noop;
  const showMainWindow = options.showMainWindow || noop;
  const hideMainWindow = options.hideMainWindow || noop;
  const showSystemWindow = options.showSystemWindow || noop;
  const hideSystemWindow = options.hideSystemWindow || noop;
  const createSystemWindow = options.createSystemWindow || noop;
  const closeSystemWindow = options.closeSystemWindow || noop;
  const sendAvoidScale = options.sendAvoidScale || noop;
  const syncSystemMonitorRunning = options.syncSystemMonitorRunning || noop;

  function getUiSettings(): UiSettings {
    return {
      layout: getLayout(),
      systemMonitorEnabled: getSystemMonitorEnabled(),
      keyboardLockHintsEnabled: getKeyboardLockHintsEnabled()
    };
  }

  function systemWindowShouldShow() {
    return getLayout() === "classic" && getSystemMonitorEnabled();
  }

  function broadcastUiSettings() {
    const payload = getUiSettings();
    const mainWindow = getMainWindow();
    const systemWindow = getSystemWindow();

    if (mainWindow && !mainWindow.isDestroyed() && isRendererReady()) {
      mainWindow.webContents.send(IPC_CHANNELS.layoutChanged, payload);
    }
    if (systemWindow && !systemWindow.isDestroyed() && isSystemRendererReady()) {
      systemWindow.webContents.send(IPC_CHANNELS.layoutChanged, payload);
    }
  }

  // The system window only exists while it can be shown (classic layout with
  // the monitor on); otherwise it would be an idle renderer process. A hidden
  // taskbar (fullscreen app) only parks it, since that is temporary.
  function applyLayoutToWindows() {
    repositionMainWindow();

    if (!systemWindowShouldShow()) {
      closeSystemWindow();
      return;
    }

    const systemWindow = getSystemWindow();
    if (!systemWindow || systemWindow.isDestroyed()) {
      createSystemWindow();
      return;
    }

    if (getTaskbarVisible()) {
      showSystemWindow();
    } else {
      hideSystemWindow();
    }
  }

  function applyTaskbarVisibility(visible: unknown) {
    const nextVisible = visible !== false;
    if (nextVisible === getTaskbarVisible()) {
      return;
    }

    setTaskbarVisibleValue(nextVisible);
    logStartup("taskbar-visibility", { visible: nextVisible });

    const mainWindow = getMainWindow();
    if (nextVisible) {
      if (isRendererReady() && mainWindow && !mainWindow.isDestroyed()) {
        showMainWindow(mainWindow);
      }
      if (isSystemRendererReady() && systemWindowShouldShow()) {
        showSystemWindow();
      }
    } else {
      if (mainWindow && !mainWindow.isDestroyed()) {
        hideMainWindow(mainWindow);
      }
      hideSystemWindow();
    }
  }

  function applyLayout(next: unknown): IslandLayout {
    const value = (typeof next === "string" && validLayouts.has(next) ? next : "top-center") as IslandLayout;
    if (value === getLayout()) {
      return getLayout();
    }

    setLayoutValue(value);
    writeUiSettings({ layout: value });
    logStartup("apply-layout", { layout: value });
    applyLayoutToWindows();
    sendAvoidScale();
    broadcastUiSettings();
    return value;
  }

  function applySystemMonitorEnabled(next: unknown): boolean {
    const value = Boolean(next);
    if (value === getSystemMonitorEnabled()) {
      return getSystemMonitorEnabled();
    }

    setSystemMonitorEnabledValue(value);
    writeUiSettings({ systemMonitorEnabled: value });
    logStartup("apply-system-monitor", { systemMonitorEnabled: value });
    syncSystemMonitorRunning();
    applyLayoutToWindows();
    broadcastUiSettings();
    return value;
  }

  function applyKeyboardLockHintsEnabled(next: unknown): boolean {
    const value = Boolean(next);
    if (value === getKeyboardLockHintsEnabled()) {
      return getKeyboardLockHintsEnabled();
    }

    setKeyboardLockHintsEnabledValue(value);
    writeUiSettings({ keyboardLockHintsEnabled: value });
    logStartup("apply-keyboard-lock-hints", { keyboardLockHintsEnabled: value });
    broadcastUiSettings();
    return value;
  }

  return {
    applyKeyboardLockHintsEnabled,
    applyLayout,
    applyLayoutToWindows,
    applySystemMonitorEnabled,
    applyTaskbarVisibility,
    broadcastUiSettings,
    getUiSettings,
    systemWindowShouldShow
  };
}
