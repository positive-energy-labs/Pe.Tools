import { defineConfig } from "vite-plus";

export default defineConfig({
  // Every package config names the same isolated-home setup (see ts/vite.config.ts).
  test: {
    globalSetup: ["../../tests/isolated-home/global-setup.ts"],
    setupFiles: ["../../tests/isolated-home/setup.ts"],
  },
});
