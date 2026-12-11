import type * as Contracts from "../shared/contracts";

export {};

// The IPC types come from src/shared/contracts.ts (shared with the preload and
// the main process); they are re-declared globally for the renderer's code.
declare global {
  interface Window {
    island?: Contracts.IslandApi;
  }

  type IslandMode = Contracts.IslandMode;
  type IslandLayout = Contracts.IslandLayout;
  type GlassStyle = "classic" | "liquid-css" | "liquid-svg";
  type GlassIntensity = "low" | "medium" | "high";
  type MediaControlAction = Contracts.MediaControlAction;
  type UiSettings = Contracts.UiSettings;
  type KeyboardLockSnapshot = Contracts.KeyboardLockSnapshot;
  type MediaControlResult = Contracts.MediaControlResult;
  type MediaSnapshot = Contracts.MediaSnapshot;
  type PrivacySnapshot = Contracts.PrivacySnapshot;
  type ClipboardItem = Contracts.ClipboardItem;
  type ClipboardSnapshot = Contracts.ClipboardSnapshot;
  type ClipboardWriteResult = Contracts.ClipboardWriteResult;
  type SystemDisk = Contracts.SystemDisk;
  type SystemSnapshot = Contracts.SystemSnapshot;
  type LyricLine = Contracts.LyricLine;
  type AgentsSnapshot = Contracts.AgentsSnapshot;
}
