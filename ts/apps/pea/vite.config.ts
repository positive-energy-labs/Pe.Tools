import { defineConfig } from "vite-plus";
import type { PackUserConfig } from "vite-plus/pack";
import { fileURLToPath } from "node:url";
import { receiptBuildDefines } from "../host/src/build-stamp.ts";
import { localMaxWorkers } from "../../tests/local-workers.ts";

const bundle: PackUserConfig = {
  outDir: "dist-installed",
  format: "esm",
  platform: "node",
  shims: true,
  outputOptions: { codeSplitting: false },
  deps: { alwaysBundle: [/./], neverBundle: ["@llamaindex/liteparse"], onlyBundle: false },
  loader: { ".wasm": "base64", ".scm": "text" },
};

export default defineConfig({
  pack: [
    {
      name: "pea-reads",
      entry: { "pea-reads": fileURLToPath(import.meta.resolve("@pe/mcps/host-reads")) },
      outDir: "dist",
      platform: "node",
      format: "esm",
      dts: false,
      deps: { alwaysBundle: [/./], onlyBundle: false },
    },
    {
      ...bundle,
      entry: ["src/main.ts"],
      clean: ["dist-installed"],
      define: { __PE_SOURCE_COMMIT__: receiptBuildDefines("release").__PE_SOURCE_COMMIT__ },
    },
    {
      ...bundle,
      entry: { "worker-entry": "../../packages/browser/src/worker-entry.ts" },
      clean: false,
    },
  ],
  lint: {
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
  fmt: {},
  test: {
    env: { PE_LANE: "dev" },
    globalSetup: ["../../tests/isolated-home/global-setup.ts"],
    setupFiles: ["../../tests/isolated-home/setup.ts"],
    testTimeout: 30_000,
    ...localMaxWorkers(),
  },
});
