import { expect, test } from "vite-plus/test";
import { readImports } from "./import-census.ts";

test("product path modules choose path rules explicitly", () => {
  for (const file of [
    "packages/host-contracts/src/product-paths.ts",
    "packages/host-contracts/src/service-identity.ts",
    "apps/host/src/acquisition.ts",
    "apps/host/src/machine.ts",
    "apps/host/src/product-paths.ts",
  ]) {
    const ambient = readImports(file).filter(
      ({ module }) => module === "node:path" || module === "path",
    );
    expect(ambient, `${file} must use the shared path rules`).toEqual([]);
  }
});
