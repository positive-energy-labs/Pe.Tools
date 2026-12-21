import { Effect } from "effect";
import type { HomeFiles } from "@pe/host-internal/home-files";
import { product } from "@pe/ducts-contract/product";
import type { Home } from "@pe/host-contracts/homes";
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

export const catalogsHome = {
  name: "duct-catalogs",
  schema: catalogReading,
  read: (homes: readonly Home[], source: CatalogDirectorySource): Promise<CatalogReading> =>
    readDuctCatalogsFromSource(homes, source),
};

export const readCatalogs = (files: HomeFiles["Service"], pointer?: string | null) =>
  Effect.map(files.home(product.homes.catalogs.key, pointer), (value) =>
    catalogReading.parse(value),
  );
