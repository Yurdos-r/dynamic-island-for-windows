const { execFile } = require("node:child_process");

function normalizeCommandOptions(options, defaultTimeout, defaultMaxBuffer) {
  if (typeof options === "number") {
    return {
      timeout: options,
      maxBuffer: defaultMaxBuffer
    };
  }

  return {
    timeout: Number.isFinite(options?.timeout) ? options.timeout : defaultTimeout,
    maxBuffer: Number.isFinite(options?.maxBuffer) ? options.maxBuffer : defaultMaxBuffer
  };
}

function runTextCommand(file, args, options) {
  const commandOptions = normalizeCommandOptions(options, 2500, 128 * 1024);

  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        encoding: "utf8",
        timeout: commandOptions.timeout,
        windowsHide: true,
        maxBuffer: commandOptions.maxBuffer
      },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          stdout: stdout?.trim() || "",
          stderr: stderr?.trim() || "",
          error: error?.message || ""
        });
      }
    );
  });
}

module.exports = {
  runTextCommand
};
