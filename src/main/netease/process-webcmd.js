const path = require("node:path");
const {
  fileExists,
  parseNeteaseExecutableFromCommand,
  parseRegistryCommandValue
} = require("./cache-reader");

// isRunning() is asked on every media poll (~3x per second). Spawning tasklist
// that often cost ~200 processes per minute, so the answer is cached briefly.
const RUNNING_CACHE_MS = 5000;

function createNeteaseProcessRuntime(options = {}) {
  const logStartup = typeof options.logStartup === "function" ? options.logStartup : () => {};
  const runTextCommand = options.runTextCommand;
  const env = options.env || process.env;
  const now = typeof options.now === "function" ? options.now : Date.now;
  const runningCacheMs = Number.isFinite(options.runningCacheMs) ? options.runningCacheMs : RUNNING_CACHE_MS;
  let executablePath;
  let runningState = { value: false, checkedAt: -Infinity };
  let runningQuery;
  // Set while island-helper's process topic reports cloudmusic.exe. Its answer
  // is pushed on change, so it never expires and tasklist is never needed.
  let pushedState = false;
  // With island-helper, tasklist is never used: before the first process value
  // (and while the helper restarts) cloudmusic.exe counts as not running.
  const pushedOnly = options.processStatePushed === true;

  async function readRegistryDefaultValue(keyPath) {
    const result = await runTextCommand("reg.exe", ["query", keyPath, "/ve"]);
    return result.ok ? parseRegistryCommandValue(result.stdout) : "";
  }

  async function getExecutablePath() {
    if (fileExists(executablePath)) {
      return executablePath;
    }

    const registryCommands = [
      await readRegistryDefaultValue("HKCU\\Software\\Classes\\orpheus\\shell\\open\\command"),
      await readRegistryDefaultValue("HKCR\\orpheus\\shell\\open\\command")
    ];
    const registryPath = registryCommands.map(parseNeteaseExecutableFromCommand).find(fileExists);

    const fallbackPaths = [
      registryPath,
      path.join(env.LOCALAPPDATA || "", "Programs", "NetEase", "CloudMusic", "cloudmusic.exe"),
      path.join(env.PROGRAMFILES || "", "NetEase", "CloudMusic", "cloudmusic.exe"),
      path.join(env["PROGRAMFILES(X86)"] || "", "NetEase", "CloudMusic", "cloudmusic.exe")
    ];

    executablePath = fallbackPaths.find(fileExists);
    return executablePath;
  }

  async function runWebCommand(message) {
    const cloudMusicPath = await getExecutablePath();

    if (!cloudMusicPath) {
      return { ok: false, error: "cloudmusic.exe not found" };
    }

    const result = await runTextCommand(cloudMusicPath, [`--webcmd=${JSON.stringify(message)}`]);

    if (!result.ok) {
      logStartup("netease-webcmd-failed", {
        command: message?.cmd,
        executablePath: cloudMusicPath,
        error: result.error,
        stderr: result.stderr
      });
    }

    return {
      ...result,
      executablePath: cloudMusicPath
    };
  }

  async function queryRunning() {
    const result = await runTextCommand(
      "tasklist.exe",
      ["/FI", "IMAGENAME eq cloudmusic.exe", "/NH"],
      {
        timeout: 2500,
        maxBuffer: 64 * 1024
      }
    );

    return result.stdout.toLowerCase().includes("cloudmusic.exe");
  }

  function noteRunning(value) {
    runningState = { value: Boolean(value), checkedAt: now() };
  }

  function setProcessState(value = {}) {
    pushedState = true;
    noteRunning(value.cloudmusic === true);
    if (typeof value.exePath === "string" && value.exePath && fileExists(value.exePath)) {
      executablePath = value.exePath;
    }
  }

  function clearProcessState() {
    pushedState = false;
    runningState = { value: pushedOnly ? false : runningState.value, checkedAt: -Infinity };
  }

  function isRunning() {
    if (pushedState || pushedOnly || now() - runningState.checkedAt < runningCacheMs) {
      return Promise.resolve(runningState.value);
    }

    // Callers in the same poll share one tasklist run.
    if (!runningQuery) {
      runningQuery = queryRunning()
        .then((value) => {
          noteRunning(value);
          return value;
        })
        .finally(() => {
          runningQuery = undefined;
        });
    }

    return runningQuery;
  }

  return {
    clearProcessState,
    getExecutablePath,
    isRunning,
    noteRunning,
    runWebCommand,
    setProcessState
  };
}

module.exports = {
  createNeteaseProcessRuntime
};
