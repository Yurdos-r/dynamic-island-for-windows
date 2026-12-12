import { resolve } from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  root: ".",
  base: "./",
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    watch: {
      // The dev build keeps Electron's user data in .tmp/, and Electron locks files
      // there (Network/Cookies). Watching them crashes Vite with EBUSY.
      ignored: ["**/.tmp/**", "**/dist/**", "**/dist-electron/**", "**/release/**", "**/native/**/target/**"]
    }
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        system: resolve(__dirname, "system.html")
      }
    }
  }
});
