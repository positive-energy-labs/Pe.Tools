import { defineConfig, type ViteUserConfig } from "vite-plus";
import { browserGuardianPlugin } from "@pe/browser/build";
import { liteParseNativePlugin } from "@pe/mcps/build";
import { join } from "node:path";
import { receiptBuildDefines } from "./src/build-stamp.ts";
import { localMaxWorkers } from "../../tests/local-workers.ts";

const browserTestFiles = ["tests/**/*.browser.test.{ts,tsx}"];
const hostTestFiles = ["tests/**/*.test.{ts,tsx}"];
const serialTestFiles = ["tests/host-binding.test.ts"];

const testDefaults = {
  // Tests import the host graph directly, so the source entry point never sets the lane.
  env: { PE_LANE: "dev" },
  testTimeout: 15_000,
  // Real HTTP and child processes need more than the default 1 s on a busy machine.
  expect: { poll: { timeout: 10_000 } },
  setupFiles: ["../../tests/isolated-home/setup.ts"],
};

type Pack = Extract<ViteUserConfig["pack"], unknown[]>[number];
const bundle: Pack = {
  format: "esm",
  platform: "node",
  shims: true,
  outputOptions: { codeSplitting: false },
  deps: { alwaysBundle: [/./], neverBundle: [/^node:/], onlyBundle: false },
  loader: { ".wasm": "base64", ".scm": "text" },
};

// Keep one module per entry. Splitting folds Undici into a CJS-default chunk and loses its named exports.
const pack: Pack[] = [
  {
    ...bundle,
    entry: { "pe-plugin": "src/plugin.ts" },
    outDir: "dist",
    clean: process.env.PE_STAGE_HOST_PAYLOAD === "1" ? ["dist", "dist-installed"] : ["dist"],
    define: receiptBuildDefines("release"),
    plugins:
      process.env.PE_STAGE_HOST_PAYLOAD === "1"
        ? [
            browserGuardianPlugin(join(import.meta.dirname, "dist-installed")),
            liteParseNativePlugin(join(import.meta.dirname, "dist-installed")),
          ]
        : [],
  },
  {
    ...bundle,
    entry: { "worker-entry": "../../packages/browser/src/worker-entry.ts" },
    outDir: "dist",
    clean: false,
  },
];

export default defineConfig(({ mode }) => ({
  pack,
  lint: {
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
  fmt: {},
  test: {
    ...testDefaults,
    globalSetup: ["../../tests/isolated-home/global-setup.ts", "./tests/build-kit.global-setup.ts"],
    ...(mode === "browser"
      ? {
          include: browserTestFiles,
          // Browser fixtures reserve 8 GiB each.
          fileParallelism: false,
        }
      : {
          projects: [
            {
              // Each file owns its product home, service files and loopback listener.
              test: {
                ...testDefaults,
                name: "host",
                include: hostTestFiles,
                exclude: [...browserTestFiles, ...serialTestFiles],
                ...localMaxWorkers(),
              },
            },
            {
              // Keep the installed-port check alone.
              test: {
                ...testDefaults,
                name: "host-lifecycle",
                include: serialTestFiles,
                fileParallelism: false,
              },
            },
          ],
        }),
  },
}));
