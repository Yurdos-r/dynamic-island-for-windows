// Builds native/island-helper (island-helper.exe) with cargo in release mode.
//
// Usage: node scripts/build-native.mjs [--optional]
//   --optional  when cargo is not installed, warn and exit 0 instead of failing.
//               The app then falls back to the PowerShell helpers.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifestPath = path.join(root, "native", "island-helper", "Cargo.toml");
const exePath = path.join(root, "native", "island-helper", "target", "release", "island-helper.exe");
const optional = process.argv.includes("--optional");

if (process.platform !== "win32") {
  console.log("[build:native] island-helper is Windows-only; skipped.");
  process.exit(0);
}

const probe = spawnSync("cargo", ["--version"], { encoding: "utf8" });
if (probe.error || probe.status !== 0) {
  const message = "[build:native] cargo was not found. Install Rust from https://rustup.rs to build island-helper.exe.";
  if (optional) {
    console.warn(`${message}\n[build:native] Continuing without it; the app will use the PowerShell helpers.`);
    process.exit(0);
  }
  console.error(message);
  process.exit(1);
}

const result = spawnSync("cargo", ["build", "--release", "--locked", "--manifest-path", manifestPath], {
  stdio: "inherit"
});
if (result.status !== 0) {
  process.exit(result.status ?? 1);
}
if (!existsSync(exePath)) {
  console.error(`[build:native] cargo finished but ${exePath} is missing.`);
  process.exit(1);
}
console.log(`[build:native] ${path.relative(root, exePath)}`);
