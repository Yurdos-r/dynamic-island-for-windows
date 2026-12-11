// Sizes, stage geometry and timing for the island windows.

export type IslandMode =
  | "idle"
  | "peek"
  | "clipboard-prompt"
  | "privacy"
  | "privacy-expanded"
  | "hover"
  | "keyboard-lock"
  | "expanded"
  | "clipboard"
  | "settings"
  | "system";

export type IslandLayout = "classic" | "top-center";

export interface Size {
  width: number;
  height: number;
}

export const ISLAND_SIZES: Readonly<Record<IslandMode, Size>> = Object.freeze({
  idle: { width: 360, height: 44 },
  peek: { width: 360, height: 48 },
  "clipboard-prompt": { width: 360, height: 48 },
  privacy: { width: 360, height: 44 },
  "privacy-expanded": { width: 360, height: 78 },
  hover: { width: 360, height: 78 },
  "keyboard-lock": { width: 360, height: 48 },
  expanded: { width: 450, height: 336 },
  clipboard: { width: 450, height: 336 },
  settings: { width: 360, height: 324 },
  system: { width: 360, height: 300 }
});

export const ISLAND_STATE_NAMES = Object.freeze({
  capsule: "胶囊",
  island: "小岛",
  card: "卡片"
});

// The window is a fixed-width transparent "stage"; the island is drawn inside it.
export const STAGE_SIZE = Object.freeze({
  width: 540,
  height: 360,
  left: 12,
  statusBarWidth: 820,
  statusBarGap: 8,
  bottom: 4,
  islandLeft: 2,
  islandBottom: 2,
  top: 4,
  islandTop: 2
});

export const TASKBAR_AVOID_GAP = 16;
export const TASKBAR_AVOID_MIN_SCALE = 0.72;

export interface HoverDetection {
  enterPadding: number;
  exitPadding: number;
  mousePadding: number;
  nearPadding?: number;
  openDelay: number;
  closeDelay: number;
  pollInterval: number;
  idlePollInterval?: number;
}

export const HOVER_DETECTION: Readonly<HoverDetection> = Object.freeze({
  enterPadding: 1,
  exitPadding: 8,
  mousePadding: 4,
  // Within this distance of the island the loop runs at pollInterval.
  nearPadding: 120,
  openDelay: 24,
  closeDelay: 180,
  pollInterval: 32,
  // Idle island, pointer far away: a slow check is enough (pointer activity and
  // mode changes wake the loop immediately).
  idlePollInterval: 500
});

export const COLLAPSE_HIT_AREA_HOLD_MS = 820;
export const NATIVE_HIT_SHAPE = process.platform === "win32";
export const NATIVE_HIT_SHAPE_PADDING = 10;
export const MIN_ANIMATION_WINDOW_HEIGHT = ISLAND_SIZES.idle.height + STAGE_SIZE.islandBottom * 2;
export const RAISE_ON_POINTER_INTERVAL_MS = 120;
export const VALID_ISLAND_MODES: ReadonlySet<string> = new Set(Object.keys(ISLAND_SIZES));
export const VALID_LAYOUTS: ReadonlySet<string> = new Set<IslandLayout>(["classic", "top-center"]);
