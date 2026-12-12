// The one definition of what crosses the main/renderer boundary: IPC channel
// names, the values the preload accepts, the snapshot shapes the main process
// sends, and the `window.island` API. The preload is bundled with this file,
// the main process imports it, and the renderer's global types derive from it.

export const ISLAND_MODES = Object.freeze([
  "idle",
  "peek",
  "clipboard-prompt",
  "privacy",
  "privacy-expanded",
  "hover",
  "keyboard-lock",
  "expanded",
  "clipboard",
  "settings",
  "system",
  "agents"
] as const);
export type IslandMode = (typeof ISLAND_MODES)[number];
export const ISLAND_MODE_SET: ReadonlySet<string> = new Set<string>(ISLAND_MODES);

export const MEDIA_CONTROL_ACTIONS = Object.freeze(["toggle-play", "previous-track", "next-track", "favorite-track"] as const);
export type MediaControlAction = (typeof MEDIA_CONTROL_ACTIONS)[number];
export const MEDIA_CONTROL_ACTION_SET: ReadonlySet<string> = new Set<string>(MEDIA_CONTROL_ACTIONS);

export const ISLAND_LAYOUTS = Object.freeze(["classic", "top-center"] as const);
export type IslandLayout = (typeof ISLAND_LAYOUTS)[number];
export const ISLAND_LAYOUT_SET: ReadonlySet<string> = new Set<string>(ISLAND_LAYOUTS);

export function isIslandMode(value: unknown): value is IslandMode {
  return typeof value === "string" && ISLAND_MODE_SET.has(value);
}

export function isMediaControlAction(value: unknown): value is MediaControlAction {
  return typeof value === "string" && MEDIA_CONTROL_ACTION_SET.has(value);
}

export function isIslandLayout(value: unknown): value is IslandLayout {
  return typeof value === "string" && ISLAND_LAYOUT_SET.has(value);
}

export const IPC_CHANNELS = Object.freeze({
  rendererReady: "island:renderer-ready",
  resize: "island:resize",
  getUiSettings: "island:get-ui-settings",
  setLayout: "island:set-layout",
  setSystemMonitor: "island:set-system-monitor",
  setKeyboardLockHints: "island:set-keyboard-lock-hints",
  setStartup: "island:set-startup",
  setAgentMonitor: "island:set-agent-monitor",
  setAgentWebhook: "island:set-agent-webhook",
  setSystemArgus: "island:set-system-argus",
  setInteracting: "island:set-interacting",
  pointerActivity: "island:pointer-activity",
  setMode: "island:set-mode",
  avoidScale: "island:avoid-scale",
  layoutChanged: "island:layout-changed",
  mediaControl: "media:control",
  mediaSeek: "media:seek",
  mediaUpdate: "media:update",
  privacyUpdate: "privacy:update",
  clipboardWrite: "clipboard:write",
  clipboardAcceptPending: "clipboard:accept-pending",
  clipboardDismissPending: "clipboard:dismiss-pending",
  clipboardClear: "clipboard:clear",
  clipboardRemove: "clipboard:remove",
  clipboardUpdate: "clipboard:update",
  keyboardLockUpdate: "keyboard-lock:update",
  systemUpdate: "system:update",
  agentsUpdate: "agents:update"
} as const);

export interface UiSettings {
  layout: IslandLayout;
  systemMonitorEnabled: boolean;
  keyboardLockHintsEnabled: boolean;
  startupEnabled: boolean;
  /** Show what the AI coding agents on this machine are doing. */
  agentMonitorEnabled: boolean;
  /** Accept pushed agent events on 127.0.0.1:47890 (see docs/agent-monitor.md). */
  agentWebhookEnabled: boolean;
  /** Read CPU, memory and GPU from Argus when it is installed and running. */
  systemArgusEnabled: boolean;
}

export const AGENT_KINDS = Object.freeze(["claude", "codex", "t3", "antigravity", "deepseek", "zcode"] as const);
export type AgentKind = (typeof AGENT_KINDS)[number];
export const AGENT_STATUSES = Object.freeze(["running", "waiting", "done", "error"] as const);
export type AgentStatus = (typeof AGENT_STATUSES)[number];

export interface AgentSession {
  /** `<kind>:<native id>`. */
  id: string;
  kind: AgentKind;
  title: string;
  /** What it is doing now ("Bash · Run the tests", "Thinking"). */
  action: string;
  status: AgentStatus;
  /** Unix ms: start of the current task, last activity, finish (done/error). */
  startedAt: number;
  updatedAt: number;
  finishedAt: number | null;
  cwd: string | null;
  model: string | null;
}

export interface AgentSourceHealth {
  kind: AgentKind;
  ok: boolean;
  detail: string;
}

export interface AgentsSnapshot {
  /** False while the monitor is off or island-helper is not running. */
  available: boolean;
  /** Active agents first (oldest start first), then recently finished ones. */
  agents: AgentSession[];
  sources: AgentSourceHealth[];
  updatedAt: number;
}

export type KeyboardLockKey = "capsLock" | "numLock";

export interface KeyboardLockSnapshot {
  key: KeyboardLockKey;
  enabled: boolean;
  changedAt: number;
  initial: boolean;
}

export interface MediaControlResult {
  ok?: boolean;
  available?: boolean;
  active?: boolean;
  action?: string;
  localOnly?: boolean;
  transport?: string;
  error?: string;
  favorited?: boolean;
  [key: string]: unknown;
}

export interface LyricLine {
  timeMs: number;
  text: string;
  translation?: string;
}

export interface MediaSnapshot {
  available: boolean;
  active: boolean;
  playing: boolean;
  status: string;
  title: string;
  artist: string;
  albumTitle?: string;
  cover?: string;
  source?: string;
  sourceApp?: string;
  controllable?: boolean;
  favorited?: boolean;
  lyrics?: LyricLine[];
  lyricsSource?: string;
  durationSeconds: number;
  positionSeconds: number;
  updatedAt: number;
}

export type PrivacyKind = "microphone" | "camera" | "location";

export interface PrivacyApp {
  kind: PrivacyKind;
  app: string;
  displayName?: string;
  startedAt: number;
}

export interface PrivacySnapshot {
  available: boolean;
  active: boolean;
  kind: PrivacyKind | "none";
  activeKinds: PrivacyKind[];
  apps?: PrivacyApp[];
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

export interface ClipboardWriteResult {
  ok?: boolean;
  error?: string;
}

export interface SystemDisk {
  name: string;
  label?: string;
  sizeGb: number;
  freeGb: number;
  usedPercent: number;
}

export type SystemState = "ok" | "warn" | "critical" | "unknown";

export interface SystemSnapshot {
  available: boolean;
  cpuPercent: number;
  memoryPercent: number;
  gpuPercent: number;
  memoryUsedGb: number;
  memoryTotalGb: number;
  diskPercent: number;
  disks: SystemDisk[];
  uptimeSeconds: number;
  coreCount: number;
  state: SystemState;
  updatedAt: number;
  /** Where CPU, memory and GPU came from; "argus" only while Argus answers. */
  source?: SystemSource;
  cpuCelsius?: number;
  cpuWatts?: number;
  gpuCelsius?: number;
}

export type SystemSource = "builtin" | "argus";

type Unsubscribe = () => void;

// `window.island`, exposed by the preload.
export interface IslandApi {
  ready(): void;
  resize(mode: IslandMode): Promise<IslandMode>;
  setInteracting(interacting: boolean): Promise<boolean>;
  notifyPointerActivity?(): void;
  controlMedia(action: MediaControlAction): Promise<MediaControlResult>;
  seekMedia(seconds: number): Promise<MediaControlResult>;
  getUiSettings(): Promise<UiSettings>;
  setLayout(layout: IslandLayout): Promise<IslandLayout>;
  setSystemMonitor(enabled: boolean): Promise<boolean>;
  setKeyboardLockHints(enabled: boolean): Promise<boolean>;
  setStartup(enabled: boolean): Promise<boolean>;
  setAgentMonitor(enabled: boolean): Promise<boolean>;
  setAgentWebhook(enabled: boolean): Promise<boolean>;
  setSystemArgus(enabled: boolean): Promise<boolean>;
  writeClipboardText(text: string): Promise<ClipboardWriteResult>;
  acceptClipboardPending(id: string): Promise<ClipboardWriteResult>;
  dismissClipboardPending(id: string): Promise<ClipboardWriteResult>;
  clearClipboardItems(): Promise<ClipboardWriteResult>;
  removeClipboardItem(id: string): Promise<ClipboardWriteResult>;
  onModeRequest(callback: (mode: IslandMode) => void): Unsubscribe;
  onAvoidScale(callback: (scale: number) => void): Unsubscribe;
  onMediaUpdate(callback: (snapshot: MediaSnapshot) => void): Unsubscribe;
  onPrivacyUpdate(callback: (snapshot: PrivacySnapshot) => void): Unsubscribe;
  onClipboardUpdate(callback: (snapshot: ClipboardSnapshot) => void): Unsubscribe;
  onSystemUpdate(callback: (snapshot: SystemSnapshot) => void): Unsubscribe;
  onKeyboardLockUpdate(callback: (snapshot: KeyboardLockSnapshot) => void): Unsubscribe;
  onAgentsUpdate(callback: (snapshot: AgentsSnapshot) => void): Unsubscribe;
  onLayoutChanged(callback: (settings: UiSettings) => void): Unsubscribe;
}
