import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      // Hindari EBUSY di Windows saat Cargo menulis/mengunci file build di src-tauri/target
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    target: ["es2022", "chrome105"],
    minify: "esbuild",
    sourcemap: false,
  },
});
