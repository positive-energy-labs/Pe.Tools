import { defineConfig } from "vite-plus";
import { proofRun } from "../../vite.config.ts";

export default defineConfig({
  root: import.meta.dirname,
  test: {
    ...proofRun,
    include: ["*.proof.ts"],
    testTimeout: 1_500,
    globalSetup: process.env.SAMPLE_SETUP ? ["../../src/setup.ts"] : [],
  },
});
