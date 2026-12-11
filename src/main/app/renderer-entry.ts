import path from "node:path";
import type { BrowserWindow } from "electron";
import type { LogStartup } from "../logger";

interface RendererEntryOptions {
  logStartup?: LogStartup;
  getDevServerUrl?: () => string;
  distDir?: string;
}

// Loaded lazily: app-paths imports electron, which tests that pass distDir
// do not provide.
function getDefaultDistDir() {
  const { getAppRootPath } = require("../app-paths") as typeof import("../app-paths");
  return path.join(getAppRootPath(), "dist");
}

function loadRendererEntry(windowToLoad: BrowserWindow, htmlFile: string, label: string, options: RendererEntryOptions = {}) {
  const logStartup = options.logStartup ?? (() => {});
  const getDevServerUrl = options.getDevServerUrl ?? (() => "");
  const distDir = options.distDir || getDefaultDistDir();
  const devServerUrl = getDevServerUrl();

  if (devServerUrl) {
    const url = new URL(htmlFile, devServerUrl).href;
    logStartup(`load-url-${label}`, url);
    windowToLoad.loadURL(url);
    return;
  }

  const filePath = path.join(distDir, htmlFile);
  logStartup(`load-file-${label}`, filePath);
  windowToLoad.loadFile(filePath).catch((error: Error) => {
    logStartup(`load-file-${label}-error`, error?.stack || error?.message || String(error));
  });
}

export {
  loadRendererEntry
};
