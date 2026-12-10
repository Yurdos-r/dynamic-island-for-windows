import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.{mjs,ts}"],
    exclude: [...configDefaults.exclude, ".claude/**", "native/**", "release/**", "dist/**", "dist-electron/**"]
  }
});
