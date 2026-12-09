import tailwindcss from "@tailwindcss/vite";
import { defineConfig, type PluginOption } from "vite-plus";

export default defineConfig(({ mode }) => ({
  plugins: tailwindcss() as PluginOption[],
  resolve: { dedupe: ["react", "react-dom"] },
  define: { "process.env.NODE_ENV": JSON.stringify(mode === "test" ? "test" : "production") },
  test: {
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    environment: "jsdom",
    // The editor tests read host-contracts' catalog, so the run takes the repo's isolated home.
    setupFiles: ["../../tests/isolated-home/setup.ts"],
    globalSetup: ["../../tests/isolated-home/global-setup.ts"],
  },
  // The standalone Pages bundle (`page/`): one script and one stylesheet the host serves as `ui/*`.
  build: {
    lib: {
      entry: "page/index.ts",
      formats: ["iife"],
      name: "PeUi",
      fileName: () => "pe-ui.js",
      cssFileName: "pe-ui",
    },
    cssCodeSplit: false,
    sourcemap: false,
  },
}));
