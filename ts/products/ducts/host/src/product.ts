import { product } from "@pe/ducts-contract/product";
import { implement } from "@pe/host-internal/product";
import { ductsCoreReads } from "./index.ts";

export const host = implement(product, {
  readings: ductsCoreReads,
  commands: {},
});
