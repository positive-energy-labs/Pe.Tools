import { defineConfig, type ViteUserConfig } from "vite-plus";
import { browserGuardianPlugin } from "@pe/browser/build";
import { liteParseNativePlugin } from "@pe/mcps/build";
import { join } from "node:path";
import { receiptBuildDefines } from "../host/src/build-stamp.ts";

type Pack = Extract<ViteUserConfig["pack"], unknown[]>[number];
const bundle: Pack = {
  outDir: "dist-installed",
  format: "esm",
  platform: "node",
  shims: true,
  outputOptions: { codeSplitting: false },
  deps: { alwaysBundle: [/./], onlyBundle: false },
  loader: { ".wasm": "base64", ".scm": "text" },
};

export default defineConfig({
  pack: [
    {
      ...bundle,
      entry: ["src/main.ts"],
      clean: ["dist-installed"],
      plugins: [
        browserGuardianPlugin(join(import.meta.dirname, "dist-installed")),
        liteParseNativePlugin(join(import.meta.dirname, "dist-installed")),
      ],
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
  // mcp.test.ts imports the host module graph (mcp-route -> receipt-export -> host-ownership),
  // which resolves PE_LANE at module load; declare the dev lane as the host's own tests do.
  test: {
    env: { PE_LANE: "dev" },
    globalSetup: ["../../tests/isolated-home/global-setup.ts"],
    setupFiles: ["../../tests/isolated-home/setup.ts"],
  },
});
