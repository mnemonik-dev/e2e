import { defineConfig } from "vite";
import { resolve } from "node:path";

export default defineConfig({
  root: resolve(__dirname, "src/approval-ui"),
  build: {
    outDir: resolve(__dirname, "dist/approval-ui"),
    emptyOutDir: true,
    sourcemap: true,
  },
});
