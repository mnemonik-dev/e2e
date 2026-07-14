// TODO(extract-approval-ui): this Vite config should move into @universal-paywall/approval-ui
// when the package is created. The e2e workspace can then depend on the package's
// built output instead of building the UI itself.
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
