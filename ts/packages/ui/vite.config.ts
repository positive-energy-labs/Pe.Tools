import tailwindcss from "@tailwindcss/vite";
import { defineConfig, type PluginOption } from "vite-plus";
import { chromiumCss } from "../../tools/chromium-css.ts";

// Chromium only (browser policy, 2026-12-09): Tailwind's optimizer targets Chrome 111 and lowers
// light-dark() into a prefers-color-scheme query, which ignores ground's inline color-scheme (a
// saved theme). Vite minifies the CSS for Chromium 123+ instead, where light-dark() is native.
export default defineConfig(({ mode }) => ({
  plugins: [tailwindcss({ optimize: false }) as PluginOption[], chromiumCss()],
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
    cssTarget: "chrome123",
    cssCodeSplit: false,
    sourcemap: false,
  },
}));
