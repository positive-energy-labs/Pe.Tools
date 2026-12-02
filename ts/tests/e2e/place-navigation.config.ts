import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    include: ["tests/e2e/place-navigation.test.ts"],
    fileParallelism: false,
    testTimeout: 150_000,
  },
});
