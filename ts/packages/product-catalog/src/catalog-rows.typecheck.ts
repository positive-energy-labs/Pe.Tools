import { builtinLocalCatalog } from "@pe/host-contracts/operation-types";
import { createPeCatalog } from "./assemble-catalog.ts";
// Compiled by this package's `check`, never run: every `@ts-expect-error` is a call `tsc` must refuse.

import { builtinHostActions } from "@pe/host-contracts/agent/semantic-actions";

const noProducts = {
  local: builtinLocalCatalog,
  reads: { inputs: {}, help: "" },
  policies: {},
  http: {},
};

export function productRowsTypecheck() {
  createPeCatalog(builtinHostActions, noProducts);
  const { http: _http, ...noHttp } = noProducts;
  // @ts-expect-error a catalog without the products' HTTP rows
  createPeCatalog(builtinHostActions, noHttp);
  const { reads: _reads, ...noReads } = noProducts;
  // @ts-expect-error a catalog without the products' named reads
  createPeCatalog(builtinHostActions, noReads);
  const { policies: _policies, ...noPolicies } = noProducts;
  // @ts-expect-error a catalog without the products' call policies
  createPeCatalog(builtinHostActions, noPolicies);
  // @ts-expect-error a catalog without the products' local rows
  createPeCatalog(builtinHostActions);
}
