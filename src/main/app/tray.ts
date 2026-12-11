import { app, Menu, Tray, nativeImage } from "electron";
import { getAppAssetPath } from "../app-paths";
import type { BrowserWindow } from "electron";
import type { IslandMode } from "../../shared/contracts";

interface IslandTrayOptions {
  labels?: { capsule: string; island: string; card: string };
  getCurrentMode?: () => IslandMode;
  getMainWindow?: () => BrowserWindow | undefined;
  repositionStageWindow?: () => void;
  resizeIsland?: (mode: IslandMode) => void;
  requestIslandMode?: (mode: IslandMode) => void;
  iconPath?: string;
}

const DEFAULT_ISLAND_STATE_NAMES = Object.freeze({
  capsule: "胶囊",
  island: "小岛",
  card: "卡片"
});

function createIslandTray(options: IslandTrayOptions = {}) {
  const labels = options.labels || DEFAULT_ISLAND_STATE_NAMES;
  const getCurrentMode = options.getCurrentMode ?? ((): IslandMode => "idle");
  const getMainWindow = options.getMainWindow ?? (() => undefined);
  const repositionStageWindow = options.repositionStageWindow ?? (() => {});
  const resizeIsland = options.resizeIsland ?? (() => {});
  const requestIslandMode = options.requestIslandMode ?? (() => {});

  const iconPath = options.iconPath || getAppAssetPath("app-icon.png");
  const trayIcon = nativeImage.createFromPath(iconPath);
  const tray = new Tray(
    trayIcon.isEmpty() ? nativeImage.createEmpty() : trayIcon.resize({ width: 16, height: 16, quality: "best" })
  );
  tray.setToolTip("动态岛");
  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: "显示小岛",
        click: () => {
          repositionStageWindow();
          getMainWindow()?.show();
          resizeIsland(getCurrentMode());
        }
      },
      {
        label: labels.capsule,
        click: () => requestIslandMode("idle")
      },
      {
        label: labels.card,
        click: () => requestIslandMode("expanded")
      },
      { type: "separator" },
      {
        label: "退出",
        click: () => {
          app.quit();
        }
      }
    ])
  );

  return tray;
}

export {
  createIslandTray
};
