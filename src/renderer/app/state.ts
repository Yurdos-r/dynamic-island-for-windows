export interface TrackState {
  title: string;
  artist: string;
  cover?: string;
  durationSeconds: number;
}

export interface LyricLine {
  timeMs: number;
  text: string;
  translation?: string;
}

export interface PrivacySnapshot {
  available: boolean;
  active: boolean;
  kind: "microphone" | "camera" | "location" | "none";
  activeKinds: Array<"microphone" | "camera" | "location">;
  apps?: Array<{
    kind: "microphone" | "camera" | "location";
    app: string;
    displayName?: string;
    startedAt: number;
  }>;
  updatedAt: number;
}

export interface ClipboardItem {
  id: string;
  text: string;
  preview: string;
  copiedAt: number;
}

export interface ClipboardSnapshot {
  active: boolean;
  text: string;
  preview: string;
  pending?: ClipboardItem;
  items: ClipboardItem[];
  updatedAt: number;
}

export interface KeyboardLockHint {
  key: KeyboardLockSnapshot["key"];
  enabled: boolean;
  label: string;
  statusText: string;
  changedAt: number;
}

export const ISLAND_STATE_NAMES = {
  capsule: "胶囊",
  island: "小岛",
  card: "卡片"
} as const;

export const GLASS_STYLE_OPTIONS: ReadonlyArray<{ id: GlassStyle; label: string; hint: string }> = [
  { id: "classic", label: "经典", hint: "默认毛玻璃" },
  { id: "liquid-css", label: "液态", hint: "通透 / 镜面高光" },
  { id: "liquid-svg", label: "液态折射", hint: "边缘折射 / 更耗性能" }
];
export const DEFAULT_GLASS_STYLE: GlassStyle = "classic";
export const GLASS_STYLE_STORAGE_KEY = "dynamic-island:glass-style";
export const GLASS_INTENSITY_OPTIONS: ReadonlyArray<{ id: GlassIntensity; label: string }> = [
  { id: "low", label: "弱" },
  { id: "medium", label: "中" },
  { id: "high", label: "强" }
];
export const DEFAULT_GLASS_INTENSITY: GlassIntensity = "medium";
export const GLASS_INTENSITY_STORAGE_KEY = "dynamic-island:glass-intensity";
/** Which Clawd clip plays for each agent state (JSON, see agent-icons.ts). */
export const CLAWD_WORK_STORAGE_KEY = "dynamic-island:clawd-work";
export const GLASS_INTENSITY_DISPLACE_SCALE: Record<GlassIntensity, number> = {
  low: 28,
  medium: 62,
  high: 104
};
export const SETTINGS_LONG_PRESS_MS = 550;
export const LAYOUT_OPTIONS: ReadonlyArray<{ id: IslandLayout; label: string; hint: string }> = [
  { id: "top-center", label: "顶部居中", hint: "屏幕顶部单胶囊" },
  { id: "classic", label: "经典", hint: "左下胶囊 / 右下系统监控" }
];
export const SETTINGS_NAV_ITEMS: ReadonlyArray<{ page: Exclude<SettingsPage, "hub">; label: string; hint: string }> = [
  { page: "appearance", label: "外观", hint: "玻璃质感与强度" },
  { page: "layout", label: "布局", hint: "胶囊位置与呈现" },
  { page: "monitor", label: "系统", hint: "系统监控与自启动" },
  { page: "agents", label: "Agent", hint: "AI 编程助手状态" }
];
export const PRIVACY_PRIORITY_TRANSITION_MS = 720;
export const PRIVACY_PRIORITY_STAGE_SWITCH_MS = 360;
export const PRIVACY_TO_MEDIA_IDLE_DELAY_MS = 140;
export const MEDIA_ENTER_TRANSITION_MS = 220;
export const MEDIA_EXIT_TRANSITION_MS = 200;
export const KEYBOARD_LOCK_HINT_DURATION_MS = 1500;
export const CAPSULE_APPEAR_TRANSITION_MS = 220;
export const PRIORITY_TRANSITION_MEDIA_TO_PRIVACY = "media-to-privacy";
export const PRIORITY_TRANSITION_PRIVACY_TO_MEDIA = "privacy-to-media";

/** "clawd" is a subpage of "agents" (not in the hub list). */
export type SettingsPage = "hub" | "appearance" | "layout" | "monitor" | "agents" | "clawd";

export interface AppState {
  mode: IslandMode;
  glassStyle: GlassStyle;
  glassIntensity: GlassIntensity;
  settingsReturnMode: IslandMode;
  settingsPage: SettingsPage;
  layout: IslandLayout;
  systemMonitorEnabled: boolean;
  keyboardLockHintsEnabled: boolean;
  startupEnabled: boolean;
  keyboardLockHint: KeyboardLockHint | undefined;
  track: TrackState;
  progressSeconds: number;
  lyrics: LyricLine[];
  privacyState: PrivacySnapshot;
  clipboardSnapshot: ClipboardSnapshot;
}

export function createDefaultTrack(): TrackState {
  return {
    title: "Cloudline",
    artist: "Lo-fi Focus",
    durationSeconds: 228
  };
}

export function createEmptyClipboardSnapshot(): ClipboardSnapshot {
  return {
    active: false,
    text: "",
    preview: "",
    items: [],
    updatedAt: 0
  };
}

export function createEmptyPrivacySnapshot(): PrivacySnapshot {
  return {
    available: false,
    active: false,
    kind: "none",
    activeKinds: [],
    apps: [],
    updatedAt: 0
  };
}
