import childProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const SYSTEM_SID = "*S-1-5-18";

// Directories under C:\ inherit "Authenticated Users: Modify", so another
// account on the machine could read the bridge token there. Drop inheritance
// and grant only the current user (plus SYSTEM). NetEase runs as the same user.
type ExecFile = (file: string, args: string[], options: { windowsHide: boolean; timeout: number }, callback: (error: Error | null) => void) => unknown;

function restrictDirectoryToCurrentUser(
  dirPath: string,
  options: { env?: NodeJS.ProcessEnv; platform?: string; execFile?: ExecFile } = {}
): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const execFile: ExecFile = options.execFile || ((file, args, execOptions, callback) => childProcess.execFile(file, args, execOptions, callback));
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

function ensureFileBridgeDir(dirPath: string) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function ensureFileBridgeDirs(dirPaths: string[]) {
  for (const dirPath of dirPaths) {
    ensureFileBridgeDir(dirPath);
  }
}

function getFileBridgePath(dirPath: string, fileName: string) {
  return path.join(dirPath, fileName);
}

function readJsonFile(filePath: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return undefined;
  }
}

function writeJsonFile(filePath: string, payload: unknown) {
  ensureFileBridgeDir(path.dirname(filePath));
  const tempPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(payload), "utf8");
  fs.renameSync(tempPath, filePath);
}

function writeJsonFileToDirs(dirPaths: string[], fileName: string, payload: unknown) {
  for (const dirPath of dirPaths) {
    writeJsonFile(getFileBridgePath(dirPath, fileName), payload);
  }
}

export {
  ensureFileBridgeDir,
  ensureFileBridgeDirs,
  getFileBridgePath,
  readJsonFile,
  restrictDirectoryToCurrentUser,
  writeJsonFile,
  writeJsonFileToDirs
};
