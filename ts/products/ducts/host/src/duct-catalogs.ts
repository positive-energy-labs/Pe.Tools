import { product } from "@pe/ducts-contract/product";
import type { Home } from "@pe/host-contracts/homes";
import type { HomeRoot } from "@pe/host-contracts/storage-types";
import { homeLeaf } from "@pe/host-internal/product";
import {
  catalogReading,
  readDuctCatalogsFromContentStore,
  readDuctCatalogsFromHomes,
  resolveCatalogSourceRelPath,
  type CatalogReading,
} from "./catalog-reader.ts";

export {
  catalogReading,
  readDuctCatalogsFromContentStore,
  readDuctCatalogsFromHomes,
  resolveCatalogSourceRelPath,
  type CatalogReading,
};

/**
 * Legacy home registration metadata for `implement(product, ...)`.
 * Portable hosts read catalogs via `readDuctCatalogsFromHomes` / `readDuctCatalogsFromContentStore`.
 */
export const catalogsHome = {
  name: "duct-catalogs",
  schema: catalogReading,
  read: async (
    _homes: readonly Home[],
    _bindHome: (home: Home) => HomeRoot,
  ): Promise<CatalogReading> => ({
    tables: Object.create(null),
    findings: [],
  }),
};

/** The `catalogs` home as a read input: every tier's catalogs for the target's project home. */
export const catalogs = homeLeaf(product, "catalogs", catalogsHome);
