import { defineConfig, type UserConfig } from "vite-plus";
import type { Vitest } from "vite-plus/test/node";
import Dispatch, { selectionFile } from "./src/dispatch.ts";
import ProofReporter from "./src/reporter.ts";

export const proofRun = {
  pool: "threads",
  maxWorkers: 1,
  maxConcurrency: 1,
  fileParallelism: false,
  testTimeout: 900_000,
  hookTimeout: 300_000,
  teardownTimeout: 60_000,
  expect: { poll: { timeout: 60_000, interval: 250 } },
} satisfies UserConfig["test"];

const hostTests = {
  testTimeout: 240_000,
  hookTimeout: 240_000,
  setupFiles: ["../isolated-home/setup.ts"],
} satisfies UserConfig["test"];
const hostSetup = ["../isolated-home/global-setup.ts"];

const inTs = (pattern: string) => ({ pattern, base: "workspace" as const });
const args = process.argv.slice(2);
const discover = process.platform !== "win32" || !!selectionFile;
const solo = ["houses.proof.ts", "hold.proof.ts"];
const named = solo.filter((file) => args.some((word) => word.endsWith(file)));
const onlySolo =
  named.length > 0 &&
  !args.some((word) => word.endsWith(".proof.ts") && !named.some((file) => word.endsWith(file)));

export default defineConfig(({ mode }) => ({
  root: import.meta.dirname,
  plugins: [
    {
      name: "proof-verdict",
      configureVitest({ vitest }: { vitest: Vitest }) {
        if (mode === "self" || mode === "browser" || args[0] === "list") return;
        if (discover) vitest.config.reporters = [new Dispatch()];
        else vitest.config.reporters.push(new ProofReporter());
      },
    },
  ],
  run: {
    tasks: {
      host: {
        command: "pnpm --filter @pe/ui --filter @pe/host --filter @pe/web build",
        env: ["NODE_ENV", "PE_WEB_CHECKOUT_HOST", "PE_PAYLOADS"],
        untrackedEnv: ["*"],
        input: [
          ...["{apps,packages,products,scripts}/**", ".generated/api-index/**", "*"].map(inTs),
          ...["node_modules", "dist", "dist-installed", ".cache", ".artifacts"].map((name) =>
            inTs(`!**/${name}/**`),
          ),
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
            env: { PE_PROOF_DISPATCH: discover ? "1" : "0" },
            include: ["*.proof.ts"],
            exclude: solo.filter((file) => !(onlySolo && named.includes(file))),
            globalSetup: selectionFile ? [] : ["./src/setup.ts"],
          },
}));
