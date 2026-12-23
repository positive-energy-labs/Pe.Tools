import { defineConfig } from "vite-plus";
import { localMaxWorkers } from "../local-workers.ts";

export default defineConfig({
  root: import.meta.dirname,
  test: { testTimeout: 300_000, ...localMaxWorkers() },
  lint: {
    options: {
      typeAware: true,
    },
  },
});
