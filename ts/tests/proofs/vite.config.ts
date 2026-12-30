import { defineConfig, type UserConfig } from "vite-plus";

export const proofRun = {
  pool: "threads",
  maxWorkers: 1,
  maxConcurrency: 1,
  fileParallelism: false,
  testTimeout: 900_000,
  hookTimeout: 300_000,
  teardownTimeout: 60_000,
  expect: { poll: { timeout: 60_000, interval: 250 } },
  reporters: ["default", `${import.meta.dirname}/src/reporter.ts`],
} satisfies UserConfig["test"];

export default defineConfig(({ mode }) => ({
  root: import.meta.dirname,
  test:
    mode === "self"
      ? {
          include: ["tests/*.test.ts"],
          testTimeout: 240_000,
          hookTimeout: 240_000,
          globalSetup: ["../isolated-home/global-setup.ts", "../test-lane.ts"],
          setupFiles: ["../isolated-home/setup.ts"],
        }
      : { ...proofRun, include: ["*.proof.ts"], globalSetup: ["./src/setup.ts"] },
}));
