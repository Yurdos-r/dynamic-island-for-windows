import fs from "node:fs";
import path from "node:path";

import { BETTERNCM_DEFAULT_ROOT, BRIDGE_DIR_NAME } from "./bridge-contract";

export interface BridgePathOptions {
  env?: NodeJS.ProcessEnv;
  getRuntimeDataPath?: (name: string) => string;
  existsSync?: (path: string) => boolean;
  fileBridgeDirs?: string[];
  includeBetterNcm?: boolean;
}

interface DirEntry {
  key: string;
  path: string;
}

// Loaded lazily: app-paths imports electron, which tests that pass
// getRuntimeDataPath do not provide.
function getDefaultRuntimeDataPath(name: string) {
  const { getRuntimeDataPath } = require("../app-paths") as typeof import("../app-paths");
  return getRuntimeDataPath(name);
}

function normalizeDir(dirPath: unknown) {
  return path.resolve(String(dirPath || "").trim());
}

function pushUniqueDir(dirs: DirEntry[], dirPath: string | undefined) {
  if (!dirPath) {
    return;
  }

  const normalized = normalizeDir(dirPath);
  const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
  if (!dirs.some((item) => item.key === key)) {
    dirs.push({ key, path: normalized });
  }
}

function resolvePrimaryFileBridgeDir(options: BridgePathOptions = {}) {
  const env = options.env || process.env;
  const configuredDir = env.DYNAMIC_ISLAND_BRIDGE_DIR;
  if (configuredDir && String(configuredDir).trim()) {
    return normalizeDir(configuredDir);
  }

  const getRuntimeDataPath = options.getRuntimeDataPath ?? getDefaultRuntimeDataPath;
  return getRuntimeDataPath(BRIDGE_DIR_NAME);
}

// BetterNCM's data directory (BETTERNCM_PROFILE overrides the default C:\betterncm).
// Returns undefined when BetterNCM is not installed, so the app never creates
// C:\betterncm on machines without it.
function resolveBetterNcmBridgeDir(options: BridgePathOptions = {}) {
  const env = options.env || process.env;
  const existsSync = options.existsSync ?? fs.existsSync;
  const profileDir = String(env.BETTERNCM_PROFILE || "").trim();
  const root = profileDir || BETTERNCM_DEFAULT_ROOT;

  try {
    return existsSync(root) ? path.join(normalizeDir(root), BRIDGE_DIR_NAME) : undefined;
  } catch {
    return undefined;
  }
}

function resolveFileBridgeDirs(options: BridgePathOptions = {}) {
  if (Array.isArray(options.fileBridgeDirs) && options.fileBridgeDirs.length) {
    const provided: DirEntry[] = [];
    options.fileBridgeDirs.forEach((dirPath) => pushUniqueDir(provided, dirPath));
    return provided.map((item) => item.path);
  }

  const dirs: DirEntry[] = [];
  pushUniqueDir(dirs, resolvePrimaryFileBridgeDir(options));
  if (options.includeBetterNcm !== false) {
    pushUniqueDir(dirs, resolveBetterNcmBridgeDir(options));
  }
  return dirs.map((item) => item.path);
}

export {
  resolveBetterNcmBridgeDir,
  resolveFileBridgeDirs,
  resolvePrimaryFileBridgeDir
};
