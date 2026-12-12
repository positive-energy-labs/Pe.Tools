import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: ["src/contracts/index.ts", "src/node/service-identity.ts", "src/agent/index.ts"],
    dts: {
      tsgo: true,
    },
  },
  lint: {
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
  fmt: {},
  test: {
    globalSetup: ["../../tests/isolated-home/global-setup.ts"],
    setupFiles: ["../../tests/isolated-home/setup.ts"],
  },
});
