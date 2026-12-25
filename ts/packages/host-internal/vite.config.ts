import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    globalSetup: ["../../tests/isolated-home/global-setup.ts"],
    setupFiles: ["../../tests/isolated-home/setup.ts"],
    testTimeout: 30_000,
  },
});
