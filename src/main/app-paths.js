const fs = require("node:fs");
const path = require("node:path");
const { app } = require("electron");

// Paths are resolved from app.getAppPath() rather than __dirname: the main
// process is bundled into dist-electron/, so __dirname no longer points into
// src/main. getAppPath() is the project root in development and
// resources/app.asar when packaged.
function getAppRootPath() {
  return app.getAppPath();
}

function ensureDirectory(dirPath) {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
  } catch {
    // Best effort; callers already tolerate logging/settings write failures.
  }
}

function configureAppUserDataPath() {
  if (!app.isPackaged) {
    app.setPath("userData", path.join(getAppRootPath(), ".tmp", "dynamic-island-user-data"));
  }

  const userDataPath = app.getPath("userData");
  ensureDirectory(userDataPath);
  return userDataPath;
}

function getUserDataPath() {
  return app.getPath("userData");
}

function getRuntimeDataPath(name) {
  const runtimePath = path.join(getUserDataPath(), name);
  ensureDirectory(runtimePath);
  return runtimePath;
}

function getStartupLogPath() {
  return path.join(getUserDataPath(), "island-startup.log");
}

function getNativeHelperPath(fileName) {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "app.asar.unpacked", "src", "main", fileName);
  }

  return path.join(getAppRootPath(), "src", "main", fileName);
}

function getAppAssetPath(fileName) {
  return path.join(getAppRootPath(), "assets", fileName);
}

module.exports = {
  configureAppUserDataPath,
  getAppAssetPath,
  getAppRootPath,
  getNativeHelperPath,
  getRuntimeDataPath,
  getStartupLogPath,
  getUserDataPath
};
