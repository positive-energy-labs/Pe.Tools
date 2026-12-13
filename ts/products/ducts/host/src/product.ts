import { product } from "@pe/ducts-contract/product";
import { implement } from "@pe/host-internal/product";
import { catalogsHome } from "./duct-catalogs.ts";
import { ductsCoreReads } from "./index.ts";

export const host = implement(product, {
  homes: { catalogs: catalogsHome },
  readings: ductsCoreReads,
  commands: {},
});
