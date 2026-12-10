import path from "node:path";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { resolveBetterNcmBridgeDir, resolveFileBridgeDirs } = require("../src/main/inflink/bridge-paths");
const { restrictDirectoryToCurrentUser } = require("../src/main/inflink/file-bridge");
const { createBridgeTokenStore } = require("../src/main/inflink/bridge-token");

const runtimeDataPath = (name) => path.join("D:\\data", name);

describe("bridge directory resolution", () => {
  it("skips the BetterNCM directory when BetterNCM is not installed", () => {
    const dirs = resolveFileBridgeDirs({ env: {}, existsSync: () => false, getRuntimeDataPath: runtimeDataPath });

    expect(dirs).toEqual([path.join("D:\\data", "dynamic-island-bridge")]);
  });

  it("adds the bridge directory inside the default BetterNCM root when it exists", () => {
    const existsSync = vi.fn((dir) => dir === "C:\\betterncm");

    expect(resolveBetterNcmBridgeDir({ env: {}, existsSync })).toBe(path.join("C:\\betterncm", "dynamic-island-bridge"));
  });

  it("honors BETTERNCM_PROFILE", () => {
    const existsSync = (dir) => dir === "E:\\ncm-profile";

    expect(resolveBetterNcmBridgeDir({ env: { BETTERNCM_PROFILE: "E:\\ncm-profile" }, existsSync })).toBe(
      path.join("E:\\ncm-profile", "dynamic-island-bridge")
    );
  });
});

describe("bridge directory permissions", () => {
  it("grants only the current user and SYSTEM, without inheritance", async () => {
    const execFile = vi.fn((_file, _args, _options, callback) => callback(null));

    const result = await restrictDirectoryToCurrentUser("C:\\betterncm\\dynamic-island-bridge", {
      env: { USERNAME: "alice", USERDOMAIN: "PC" },
      platform: "win32",
      execFile
    });

    expect(result.ok).toBe(true);
    expect(execFile).toHaveBeenCalledWith(
      "icacls.exe",
      [
        "C:\\betterncm\\dynamic-island-bridge",
        "/inheritance:r",
        "/grant:r",
        "PC\\alice:(OI)(CI)F",
        "/grant:r",
        "*S-1-5-18:(OI)(CI)F"
      ],
      expect.objectContaining({ windowsHide: true }),
      expect.any(Function)
    );
  });

  it("is skipped off Windows", async () => {
    const execFile = vi.fn();

    expect(await restrictDirectoryToCurrentUser("/tmp/x", { env: { USERNAME: "a" }, platform: "linux", execFile })).toEqual({
      ok: false,
      skipped: true
    });
    expect(execFile).not.toHaveBeenCalled();
  });
});

describe("bridge token", () => {
  it("generates a new token for every store instead of reusing one from disk", () => {
    const first = createBridgeTokenStore({ tokenPaths: [] });
    const second = createBridgeTokenStore({ tokenPaths: [] });

    expect(first.token).toMatch(/^[0-9a-f]{64}$/);
    expect(second.token).not.toBe(first.token);
  });
});
