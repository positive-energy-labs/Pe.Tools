import tailwindcss from "@tailwindcss/vite";
import { defineConfig, type PluginOption } from "vite-plus";
import { chromiumCss } from "../../tools/chromium-css.ts";

export default defineConfig(({ mode }) => ({
  plugins: [tailwindcss({ optimize: false }) as PluginOption[], chromiumCss()],
  resolve: { dedupe: ["react", "react-dom"] },
  define: { "process.env.NODE_ENV": JSON.stringify(mode === "test" ? "test" : "production") },
  test: {
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    setupFiles: ["../../tests/isolated-home/setup.ts"],
    globalSetup: ["../../tests/isolated-home/global-setup.ts"],
  },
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
