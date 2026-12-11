// Bundles the Electron main process and the preload script into dist-electron/.
// Bundling lets the sandboxed preload import src/shared/* (a sandboxed preload
// cannot require local files at runtime) and compiles the TypeScript.
//
// Usage: node scripts/build-main.mjs [--watch]
import { build, context } from "esbuild";

const watch = process.argv.includes("--watch");

const shared = {
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  sourcemap: true,
  logLevel: "info",
  // electron is provided by the runtime.
  external: ["electron"]
};

const configs = [
  { ...shared, entryPoints: { main: "src/main/main.ts" }, outdir: "dist-electron" },
  { ...shared, entryPoints: { preload: "src/main/preload.ts" }, outdir: "dist-electron" }
];

if (watch) {
  const contexts = await Promise.all(configs.map((config) => context(config)));
  await Promise.all(contexts.map((ctx) => ctx.watch()));
} else {
  await Promise.all(configs.map((config) => build(config)));
}
