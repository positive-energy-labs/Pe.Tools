import { defineConfig } from "vite-plus";
import { localMaxWorkers } from "../../tests/local-workers.ts";

export default defineConfig({
  pack: {
    entry: ["src/contracts/index.ts", "src/service-identity.ts"],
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
    ...localMaxWorkers(),
  },
});
