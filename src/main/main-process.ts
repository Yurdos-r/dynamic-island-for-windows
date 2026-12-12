import path from "node:path";
import { app, BrowserWindow, ipcMain, screen, type Tray } from "electron";
import type { IslandProviderOrchestrator } from "./app/provider-orchestrator";
import type { IslandWindowManager } from "./window/window-manager";
import { getDevServerUrl, installSecurityGuards } from "./app/security";
import { loadRendererEntry } from "./app/renderer-entry";
import { createIslandTray } from "./app/tray";
import { createIslandProviderOrchestrator } from "./app/provider-orchestrator";
import { configureAppUserDataPath, getAppAssetPath, getStartupLogPath } from "./app-paths";
import { registerIslandIpcHandlers } from "./ipc-handlers";
import { createStartupLogger } from "./logger";
import { startReporting as startSpawnReporting } from "./diagnostics/spawn-counter";
import { applyStartupEnabled, readStartupEnabled } from "./startup-settings";
import { IPC_CHANNELS, type UiSettings } from "../shared/contracts";
import { createIslandWindowManager } from "./window/window-manager";
import { ISLAND_STATE_NAMES } from "./window/config";
import { DEFAULT_SETTINGS, VALID_LAYOUTS, readUiSettings, writeUiSettings } from "./settings-store";

const FORCE_SOFTWARE_RENDERING = process.argv.includes("--software-rendering");

if (FORCE_SOFTWARE_RENDERING) {
  app.commandLine.appendSwitch("disable-gpu");
  app.commandLine.appendSwitch("disable-gpu-sandbox");
  app.commandLine.appendSwitch("in-process-gpu");
  app.commandLine.appendSwitch("use-angle", "swiftshader");
  app.commandLine.appendSwitch("use-gl", "angle");
  app.commandLine.appendSwitch("disable-direct-composition");
  app.commandLine.appendSwitch("disable-features", "DirectComposition");
} else {
  app.commandLine.appendSwitch("enable-gpu-rasterization");
  app.commandLine.appendSwitch("enable-zero-copy");
}

const OPAQUE_WINDOW = process.argv.includes("--opaque-window");

let tray: Tray | undefined;
let providers: IslandProviderOrchestrator | undefined;
let windowManager: IslandWindowManager | undefined;
// Settings that only drive providers, not the windows: the agent monitor and the
// system monitor's data source.
type ProviderSettings = Pick<UiSettings, "agentMonitorEnabled" | "agentWebhookEnabled" | "systemArgusEnabled">;
function pickProviderSettings(settings: UiSettings): ProviderSettings {
  return {
    agentMonitorEnabled: settings.agentMonitorEnabled,
    agentWebhookEnabled: settings.agentWebhookEnabled,
    systemArgusEnabled: settings.systemArgusEnabled
  };
}
let providerSettings: ProviderSettings = pickProviderSettings(DEFAULT_SETTINGS);

app.setName("Dynamic Island for Windows");
if (process.platform === "win32") {
  app.setAppUserModelId("com.open-tools.dynamic-island-for-windows");
}
configureAppUserDataPath();
const { logStartup, installGlobalErrorHandlers } = createStartupLogger(getStartupLogPath());
installGlobalErrorHandlers();
startSpawnReporting(logStartup);

function getCurrentUiSettings() {
  return {
    ...(windowManager?.getUiSettings() ?? DEFAULT_SETTINGS),
    ...providerSettings,
    startupEnabled: readStartupEnabled()
  };
}

function broadcastUiSettings() {
  const payload = getCurrentUiSettings();
  BrowserWindow.getAllWindows().forEach((win) => {
    if (!win.isDestroyed()) {
      win.webContents.send(IPC_CHANNELS.layoutChanged, payload);
    }
  });
}

function applyProviderSettings(patch: Partial<ProviderSettings>) {
  providerSettings = pickProviderSettings(writeUiSettings({ ...providerSettings, ...patch }));
  logStartup("apply-provider-settings", providerSettings);
  providers?.syncAgentMonitor(providerSettings);
  providers?.syncSystemSource(providerSettings);
  broadcastUiSettings();
  return providerSettings;
}

function registerIpcHandlers() {
  registerIslandIpcHandlers({
    ipcMain,
    assertMainFrameSender: (event) => windowManager?.assertMainFrameSender(event) ?? false,
    assertSystemFrameSender: (event) => windowManager?.assertSystemFrameSender(event) ?? false,
    getCurrentMode: () => windowManager?.getCurrentMode() ?? "idle",
    getUiSettings: getCurrentUiSettings,
    onSystemRendererReady: () => windowManager?.handleSystemRendererReady(),
    onMainRendererReady: () => {
      windowManager?.handleMainRendererReady();
      providers?.startMainProviders(getCurrentUiSettings());
    },
    resizeSystemIsland: (mode) => windowManager?.resizeSystemIsland(mode),
    resizeIsland: (mode) => windowManager?.resizeIsland(mode),
    applyLayout: (layout) => windowManager?.applyLayout(layout),
    applySystemMonitorEnabled: (enabled) => windowManager?.applySystemMonitorEnabled(enabled),
    applyKeyboardLockHintsEnabled: (enabled) => {
      const result = windowManager?.applyKeyboardLockHintsEnabled(enabled);
      // Lock keys are only watched while their hints are on.
      providers?.syncKeyboardLockHintsRunning(getCurrentUiSettings().keyboardLockHintsEnabled);
      return result;
    },
    applyStartupEnabled: (enabled) => {
      const startupEnabled = applyStartupEnabled(Boolean(enabled));
      writeUiSettings({ startupEnabled });
      logStartup("apply-startup", { startupEnabled });
      broadcastUiSettings();
      return startupEnabled;
    },
    applyAgentMonitorEnabled: (enabled) => applyProviderSettings({ agentMonitorEnabled: enabled }).agentMonitorEnabled,
    applyAgentWebhookEnabled: (enabled) => applyProviderSettings({ agentWebhookEnabled: enabled }).agentWebhookEnabled,
    applySystemArgusEnabled: (enabled) => applyProviderSettings({ systemArgusEnabled: enabled }).systemArgusEnabled,
    setSystemInteracting: (interacting) => windowManager?.setSystemInteracting(interacting),
    wakeMainHover: () => windowManager?.wakeHoverDetection(),
    wakeSystemHover: () => windowManager?.wakeSystemHoverDetection(),
    setMainInteracting: (interacting) => windowManager?.setMainInteracting(interacting),
    controlMedia: (action) => providers?.controlMedia(action) ?? { ok: false, available: false },
    seekMedia: (seconds) => providers?.seekMedia(seconds) ?? { ok: false, available: false },
    writeClipboardText: (text) => providers?.writeClipboardText(text) ?? { ok: false, error: "Clipboard monitor is not available." },
    acceptClipboardPending: (id) => providers?.acceptClipboardPending(id) ?? { ok: false, error: "Clipboard monitor is not available." },
    dismissClipboardPending: (id) => providers?.dismissClipboardPending(id) ?? { ok: false, error: "Clipboard monitor is not available." },
    clearClipboardItems: () => providers?.clearClipboardItems() ?? { ok: false, error: "Clipboard monitor is not available." },
    removeClipboardItem: (id) => providers?.removeClipboardItem(id) ?? { ok: false, error: "Clipboard monitor is not available." }
  });
}

function createTray() {
  tray = createIslandTray({
    labels: ISLAND_STATE_NAMES,
    getCurrentMode: () => windowManager?.getCurrentMode() ?? "idle",
    getMainWindow: () => windowManager?.getMainWindow(),
    repositionStageWindow: () => windowManager?.repositionStageWindow(),
    resizeIsland: (mode) => windowManager?.resizeIsland(mode),
    requestIslandMode: (mode) => windowManager?.requestIslandMode(mode)
  });
}

function showExistingWindow() {
  windowManager?.showExistingWindow();
}

function createWindows() {
  windowManager?.createWindow();
  // Only in the classic layout with the system monitor on; the policy creates
  // or closes it when those settings change.
  windowManager?.ensureSystemWindow();
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  logStartup("second-instance-quit");
  app.quit();
} else {
  app.on("second-instance", showExistingWindow);

  app.whenReady().then(() => {
    logStartup("app-ready", { argv: process.argv });
    installSecurityGuards({ getDevServerUrl, logStartup });

    const ui = readUiSettings();
    if (ui.startupEnabled) {
      ui.startupEnabled = applyStartupEnabled(true);
    } else {
      ui.startupEnabled = readStartupEnabled();
    }
    logStartup("ui-settings", ui);
    providerSettings = pickProviderSettings(ui);

    windowManager = createIslandWindowManager({
      getDevServerUrl,
      initialUiSettings: ui,
      loadRendererEntry,
      logStartup,
      opaqueWindow: OPAQUE_WINDOW,
      preloadPath: path.join(__dirname, "preload.js"),
      iconPath: getAppAssetPath("app-icon.ico"),
      validLayouts: VALID_LAYOUTS,
      writeUiSettings,
      onSystemMonitorRunningChange: (enabled) => providers?.syncSystemMonitorRunning(enabled)
    });

    providers = createIslandProviderOrchestrator({
      logStartup,
      emitMediaSnapshot: (snapshot) => windowManager?.handleMediaSnapshot(snapshot),
      emitClipboardSnapshot: (snapshot) => windowManager?.handleClipboardSnapshot(snapshot),
      emitKeyboardLockSnapshot: (snapshot) => windowManager?.handleKeyboardLockSnapshot(snapshot),
      emitAgentsSnapshot: (snapshot) => windowManager?.handleAgentsSnapshot(snapshot),
      emitPrivacySnapshot: (snapshot) => windowManager?.handlePrivacySnapshot(snapshot),
      emitSystemSnapshot: (snapshot) => windowManager?.handleSystemSnapshot(snapshot),
      emitTaskbarSnapshot: (snapshot) => windowManager?.handleTaskbarSnapshot(snapshot)
    });
    // Before the window manager starts the system monitor, so its first poll
    // already uses the chosen source.
    providers.syncSystemSource(providerSettings);

    createWindows();
    createTray();
    registerIpcHandlers();
    providers.startTaskbarWatch();

    screen.on("display-metrics-changed", windowManager.repositionAllStageWindows);
    screen.on("display-added", windowManager.repositionAllStageWindows);
    screen.on("display-removed", windowManager.repositionAllStageWindows);
  });

  app.on("activate", () => {
    showExistingWindow();
  });

  // Listening is what keeps the app running when its windows close (only the
  // tray's Quit ends it); window-all-closed has no default to prevent.
  app.on("window-all-closed", () => {
    logStartup("window-all-closed");
  });

  app.on("before-quit", () => {
    logStartup("before-quit");
    windowManager?.dispose();
    providers?.stopAll();
    tray?.destroy();
  });

  app.on("will-quit", () => {
    logStartup("will-quit");
  });

  app.on("quit", (_event, exitCode) => {
    logStartup("quit", { exitCode });
  });
}
