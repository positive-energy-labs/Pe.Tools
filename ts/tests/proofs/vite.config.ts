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

const hostTests = {
  testTimeout: 240_000,
  hookTimeout: 240_000,
  setupFiles: ["../isolated-home/setup.ts"],
} satisfies UserConfig["test"];
const hostSetup = ["../isolated-home/global-setup.ts"];

const inTs = (pattern: string) => ({ pattern, base: "workspace" as const });
const args = process.argv.slice(2);
const onlyHouses =
  args.some((word) => word.includes("houses")) &&
  !args.some((word) => word.endsWith(".proof.ts") && !word.includes("houses"));

export default defineConfig(({ mode }) => ({
  root: import.meta.dirname,
  run: {
    tasks: {
      host: {
        command: "pnpm --filter @pe/ui --filter @pe/host --filter @pe/web build",
        env: ["NODE_ENV", "PE_WEB_CHECKOUT_HOST", "PE_PAYLOADS"],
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
          ...hostTests,
          include: ["tests/*.test.ts"],
          exclude: ["tests/**/*.browser.test.ts"],
          globalSetup: [...hostSetup, "../test-lane.ts"],
        }
      : mode === "browser"
        ? {
            ...hostTests,
            include: ["tests/**/*.browser.test.ts"],
            expect: { poll: { timeout: 60_000 } },
            globalSetup: [...hostSetup, "../../apps/host/tests/builds.global-setup.ts"],
          }
        : {
            ...proofRun,
            include: ["*.proof.ts"],
            exclude: onlyHouses ? [] : ["houses.proof.ts"],
            globalSetup: ["./src/setup.ts"],
          },
}));
