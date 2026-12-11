import { execFile } from "node:child_process";

export interface CommandOptions {
  timeout?: number;
  maxBuffer?: number;
}

export interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  error: string;
}

export type RunTextCommand = (file: string, args: string[], options?: number | CommandOptions) => Promise<CommandResult>;

function normalizeCommandOptions(options: number | CommandOptions | undefined, defaultTimeout: number, defaultMaxBuffer: number) {
  if (typeof options === "number") {
    return {
      timeout: options,
      maxBuffer: defaultMaxBuffer
    };
  }

  return {
    timeout: Number.isFinite(options?.timeout) ? Number(options?.timeout) : defaultTimeout,
    maxBuffer: Number.isFinite(options?.maxBuffer) ? Number(options?.maxBuffer) : defaultMaxBuffer
  };
}

const runTextCommand: RunTextCommand = (file, args, options) => {
  const commandOptions = normalizeCommandOptions(options, 2500, 128 * 1024);

  return new Promise<CommandResult>((resolve) => {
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
};

export {
  runTextCommand
};
