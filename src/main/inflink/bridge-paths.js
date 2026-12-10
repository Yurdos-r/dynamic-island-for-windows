const fs = require("node:fs");
const path = require("node:path");

const { BETTERNCM_DEFAULT_ROOT, BRIDGE_DIR_NAME } = require("./bridge-contract");

function normalizeDir(dirPath) {
  return path.resolve(String(dirPath || "").trim());
}

function pushUniqueDir(dirs, dirPath) {
  if (!dirPath) {
    return;
  }

  const normalized = normalizeDir(dirPath);
  const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
  if (!dirs.some((item) => item.key === key)) {
    dirs.push({ key, path: normalized });
  }
}

function resolvePrimaryFileBridgeDir(options = {}) {
  const env = options.env || process.env;
  const configuredDir = env.DYNAMIC_ISLAND_BRIDGE_DIR;
  if (configuredDir && String(configuredDir).trim()) {
    return normalizeDir(configuredDir);
  }

  const getRuntimeDataPath =
    typeof options.getRuntimeDataPath === "function"
      ? options.getRuntimeDataPath
      : require("../app-paths").getRuntimeDataPath;
  return getRuntimeDataPath(BRIDGE_DIR_NAME);
}

// BetterNCM's data directory (BETTERNCM_PROFILE overrides the default C:\betterncm).
// Returns undefined when BetterNCM is not installed, so the app never creates
// C:\betterncm on machines without it.
function resolveBetterNcmBridgeDir(options = {}) {
  const env = options.env || process.env;
  const existsSync = typeof options.existsSync === "function" ? options.existsSync : fs.existsSync;
  const profileDir = String(env.BETTERNCM_PROFILE || "").trim();
  const root = profileDir || BETTERNCM_DEFAULT_ROOT;

  try {
    return existsSync(root) ? path.join(normalizeDir(root), BRIDGE_DIR_NAME) : undefined;
  } catch {
    return undefined;
  }
}

function resolveFileBridgeDirs(options = {}) {
  if (Array.isArray(options.fileBridgeDirs) && options.fileBridgeDirs.length) {
    const provided = [];
    options.fileBridgeDirs.forEach((dirPath) => pushUniqueDir(provided, dirPath));
    return provided.map((item) => item.path);
  }

  const dirs = [];
  pushUniqueDir(dirs, resolvePrimaryFileBridgeDir(options));
  if (options.includeBetterNcm !== false) {
    pushUniqueDir(dirs, resolveBetterNcmBridgeDir(options));
  }
  return dirs.map((item) => item.path);
}

module.exports = {
  resolveBetterNcmBridgeDir,
  resolveFileBridgeDirs,
  resolvePrimaryFileBridgeDir
};
