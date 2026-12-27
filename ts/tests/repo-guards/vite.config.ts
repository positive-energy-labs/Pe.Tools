import { defineConfig } from "vite-plus";

export default defineConfig({
  root: import.meta.dirname,
  test: { testTimeout: 300_000, globalSetup: ["../test-lane.ts"] },
  lint: {
    options: {
      typeAware: true,
    },
  },
});
