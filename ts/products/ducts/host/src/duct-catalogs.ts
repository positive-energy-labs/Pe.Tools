import { product } from "@pe/ducts-contract/product";
import type { Home } from "@pe/host-contracts/homes";
import type { HomeRoot } from "@pe/host-contracts/storage-types";
import { desktopHomeDirectorySource } from "@pe/host-internal/home-files";
import { homeLeaf } from "@pe/host-internal/product";
import {
  catalogReading,
  readDuctCatalogsFromContentStore,
  readDuctCatalogsFromHomes,
  readDuctCatalogsFromSource,
  resolveCatalogSourceRelPath,
  type CatalogDirectorySource,
  type CatalogReading,
} from "./catalog-reader.ts";

export {
  catalogReading,
  readDuctCatalogsFromContentStore,
  readDuctCatalogsFromHomes,
  readDuctCatalogsFromSource,
  resolveCatalogSourceRelPath,
  type CatalogDirectorySource,
  type CatalogReading,
};

/**
 * Home registration for `implement(product, ...)`: reads real catalog files across every home
 * via `readDuctCatalogsFromSource` and `@pe/host-internal/home-files` (zero `node:*` imports here).
 * Portable hosts read catalogs via `readDuctCatalogsFromHomes` / `readDuctCatalogsFromContentStore`.
 */
export const catalogsHome = {
  name: "duct-catalogs",
  schema: catalogReading,
  read: (homes: readonly Home[], _bindHome: (home: Home) => HomeRoot): Promise<CatalogReading> =>
    readDuctCatalogsFromSource(homes, desktopHomeDirectorySource),
};

/** The `catalogs` home as a read input: every tier's catalogs for the target's project home. */
export const catalogs = homeLeaf(product, "catalogs", catalogsHome);
