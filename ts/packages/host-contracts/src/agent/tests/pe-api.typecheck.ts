// Compiled by this package's `check`, never run: every `@ts-expect-error` is a call `tsc` must refuse.
import { createPeCatalog, noProducts } from "../command-catalog.ts";
import { builtinHostActions } from "../semantic-actions.ts";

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
