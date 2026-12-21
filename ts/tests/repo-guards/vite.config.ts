import { defineConfig } from "vite-plus";

export default defineConfig({
  root: import.meta.dirname,
  test: { fileParallelism: false },
  lint: {
    options: {
      typeAware: true,
    },
  },
});
