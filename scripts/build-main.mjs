// Bundles the Electron main process and the preload script into dist-electron/.
// Bundling lets the sandboxed preload import src/shared/* (a sandboxed preload
// cannot require local files at runtime) and lets main-process code mix JS and TS.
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
  // electron is provided by the runtime; koffi ships a native .node binary.
  external: ["electron", "koffi"]
};

const configs = [
  { ...shared, entryPoints: { main: "src/main/main.js" }, outdir: "dist-electron" },
  { ...shared, entryPoints: { preload: "src/main/preload.js" }, outdir: "dist-electron" }
];

if (watch) {
  const contexts = await Promise.all(configs.map((config) => context(config)));
  await Promise.all(contexts.map((ctx) => ctx.watch()));
} else {
  await Promise.all(configs.map((config) => build(config)));
}
