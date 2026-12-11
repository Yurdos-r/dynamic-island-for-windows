const path = require("node:path");
const {
  fileExists,
  parseNeteaseExecutableFromCommand,
  parseRegistryCommandValue
} = require("./cache-reader");

// Whether cloudmusic.exe runs comes from island-helper's process topic
// (setProcessState), pushed on change. Before its first value, and while the
// helper restarts, NetEase counts as not running. The SMTC session can also
// vouch for it (noteRunning) when NetEase publishes one.
function createNeteaseProcessRuntime(options = {}) {
  const logStartup = typeof options.logStartup === "function" ? options.logStartup : () => {};
  const runTextCommand = options.runTextCommand;
  const env = options.env || process.env;
  let executablePath;
  let running = false;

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

  function noteRunning(value) {
    running = Boolean(value);
  }

  function setProcessState(value = {}) {
    noteRunning(value.cloudmusic === true);
    if (typeof value.exePath === "string" && value.exePath && fileExists(value.exePath)) {
      executablePath = value.exePath;
    }
  }

  function clearProcessState() {
    running = false;
  }

  function isRunning() {
    return Promise.resolve(running);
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
