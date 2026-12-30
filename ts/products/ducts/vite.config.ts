import { defineConfig } from "vite-plus";
import { productTest } from "../../tests/isolated-home/product.ts";
import { fileURLToPath } from "node:url";

export default defineConfig({
  define: {
    __PE_WEB_RECEIPT_BUILD__: JSON.stringify({ version: "test", build: "test", commit: "test" }),
  },
  resolve: { dedupe: ["react", "react-dom"] },
  test: {
    ...productTest,
    setupFiles: [
      ...productTest.setupFiles,
      fileURLToPath(import.meta.resolve("@pe/web-kernel/test-setup")),
    ],
  },
});
