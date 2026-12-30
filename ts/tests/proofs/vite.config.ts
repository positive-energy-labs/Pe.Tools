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

const inTs = (pattern: string) => ({ pattern, base: "workspace" as const });
const onlyHouses =
  process.argv.some((word) => word.includes("houses")) &&
  !process.argv.some((word) => word.endsWith(".proof.ts") && !word.includes("houses"));

export default defineConfig(({ mode }) => ({
  root: import.meta.dirname,
  run: {
    tasks: {
      host: {
        command: "pnpm --filter @pe/ui --filter @pe/host --filter @pe/web build",
        env: ["PE_WEB_CHECKOUT_HOST", "PE_PAYLOADS"],
        untrackedEnv: ["*"],
        input: [
          ...["{apps,packages,products,scripts}/**", "*"].map(inTs),
          ...["node_modules", "dist", ".cache", ".artifacts"].map((name) => inTs(`!**/${name}/**`)),
        ],
        output: ["packages/ui", "apps/host", "apps/web"].map((name) => inTs(`${name}/dist/**`)),
      },
    },
  },
  test:
    mode === "self"
      ? {
          include: ["tests/*.test.ts"],
          testTimeout: 240_000,
          hookTimeout: 240_000,
          globalSetup: ["../isolated-home/global-setup.ts", "../test-lane.ts"],
          setupFiles: ["../isolated-home/setup.ts"],
        }
      : {
          ...proofRun,
          include: ["*.proof.ts"],
          exclude: onlyHouses ? [] : ["houses.proof.ts"],
          globalSetup: ["./src/setup.ts"],
        },
}));
