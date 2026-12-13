import { Effect } from "effect";
import type { HomeFiles } from "@pe/host-internal/home-files";
import { product } from "@pe/ducts-contract/product";
import type { Home } from "@pe/host-contracts/homes";
import type { HomeRoot } from "@pe/host-contracts/storage-types";
import { desktopHomeDirectorySource } from "@pe/host-internal/home-files";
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

export const readCatalogs = (files: HomeFiles["Service"], pointer?: string | null) =>
  Effect.map(files.home(product.homes.catalogs.key, pointer), (value) =>
    catalogReading.parse(value),
  );
