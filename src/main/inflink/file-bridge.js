const childProcess = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const SYSTEM_SID = "*S-1-5-18";

// Directories under C:\ inherit "Authenticated Users: Modify", so another
// account on the machine could read the bridge token there. Drop inheritance
// and grant only the current user (plus SYSTEM). NetEase runs as the same user.
function restrictDirectoryToCurrentUser(dirPath, options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const execFile = options.execFile || childProcess.execFile;
  const user = env.USERNAME ? (env.USERDOMAIN ? `${env.USERDOMAIN}\\${env.USERNAME}` : env.USERNAME) : "";

  if (platform !== "win32" || !user) {
    return Promise.resolve({ ok: false, skipped: true });
  }

  return new Promise((resolve) => {
    execFile(
      "icacls.exe",
      [dirPath, "/inheritance:r", "/grant:r", `${user}:(OI)(CI)F`, "/grant:r", `${SYSTEM_SID}:(OI)(CI)F`],
      { windowsHide: true, timeout: 5000 },
      (error) => resolve({ ok: !error, error: error ? error.message : "" })
    );
  });
}

function ensureFileBridgeDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function ensureFileBridgeDirs(dirPaths) {
  for (const dirPath of dirPaths) {
    ensureFileBridgeDir(dirPath);
  }
}

function getFileBridgePath(dirPath, fileName) {
  return path.join(dirPath, fileName);
}

function readJsonFile(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return undefined;
  }
}

function writeJsonFile(filePath, payload) {
  ensureFileBridgeDir(path.dirname(filePath));
  const tempPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(payload), "utf8");
  fs.renameSync(tempPath, filePath);
}

function writeJsonFileToDirs(dirPaths, fileName, payload) {
  for (const dirPath of dirPaths) {
    writeJsonFile(getFileBridgePath(dirPath, fileName), payload);
  }
}

module.exports = {
  ensureFileBridgeDir,
  ensureFileBridgeDirs,
  getFileBridgePath,
  readJsonFile,
  restrictDirectoryToCurrentUser,
  writeJsonFile,
  writeJsonFileToDirs
};
