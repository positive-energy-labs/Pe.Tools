import { defineConfig } from "vite-plus";
import type { PackUserConfig } from "vite-plus/pack";
import { liteParseNativePlugin } from "@pe/mcps/build";
import { join } from "node:path";
import { receiptBuildDefines } from "./src/build-stamp.ts";
import { localMaxWorkers } from "../../tests/local-workers.ts";

const browserTestFiles = ["tests/**/*.browser.test.{ts,tsx}"];
const hostTestFiles = ["tests/**/*.test.{ts,tsx}"];
const testDefaults = {
  env: { PE_LANE: "dev" },
  testTimeout: 30_000,
  expect: { poll: { timeout: 10_000 } },
  setupFiles: ["../../tests/isolated-home/setup.ts"],
};

const installed = process.env.PE_STAGE_HOST_PAYLOAD === "1";
const bundle: PackUserConfig = {
  format: "esm",
  platform: "node",
  shims: true,
  outputOptions: { codeSplitting: false },
  deps: {
    alwaysBundle: [/./],
    neverBundle: installed ? [/^node:/, "@llamaindex/liteparse"] : [/^node:/],
    onlyBundle: false,
  },
  loader: { ".wasm": "base64", ".scm": "text" },
};

const sdk: PackUserConfig = {
  ...bundle,
  outputOptions: {},
  entry: {
    "browser/index": "../../packages/browser/src/index.ts",
    "mcps/host-client": "../../packages/mcps/src/shared/host-client.ts",
    "ducts-domain/index": "../../products/ducts/domain/src/standalone.ts",
  },
  outDir: "dist/sdk",
  clean: false,
};

const pack: PackUserConfig[] = [
  {
    ...bundle,
    entry: { "pe-plugin": "src/plugin.ts" },
    outDir: "dist",
    clean: installed ? ["dist", "dist-installed"] : ["dist"],
    define: receiptBuildDefines("release"),
    plugins: installed ? [liteParseNativePlugin(join(import.meta.dirname, "dist-installed"))] : [],
  },
  sdk,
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
    globalSetup: [
      "../../tests/isolated-home/global-setup.ts",
      "./tests/build-ui.global-setup.ts",
      "./tests/build-space-runner.global-setup.ts",
    ],
    ...(mode === "browser"
      ? {
          include: browserTestFiles,
          fileParallelism: false,
        }
      : { include: hostTestFiles, exclude: browserTestFiles, ...localMaxWorkers() }),
  },
}));
