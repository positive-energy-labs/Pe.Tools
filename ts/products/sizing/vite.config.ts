import { defineConfig } from "vite-plus";
import { productTest } from "../../tests/isolated-home/product.ts";

export default defineConfig({ test: productTest });
