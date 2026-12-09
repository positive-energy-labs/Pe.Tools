import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";

const toolDir = dirname(fileURLToPath(import.meta.url));

export default {
  root: toolDir,
  // Chromium only: no Tailwind lowering of light-dark() (see apps/web/vite.config.ts).
  plugins: [tailwindcss({ optimize: false })],
  cacheDir: process.env.HOST_WORLD_VITE_CACHE_DIR,
  server: {
    host: "127.0.0.1",
    port: 4780,
    strictPort: false,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:4781",
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: resolve(toolDir, "../../../.artifacts/host-world-dist"),
    emptyOutDir: true,
    cssTarget: "chrome123",
  },
};
