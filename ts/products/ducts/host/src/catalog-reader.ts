/**
 * Portable duct catalogs reader over `@pe/host-core`'s `HomeRead` / `ContentStore`
 * (ADR 0072, Seam 3). Zero `node:*` imports, zero `@pe/host-internal` imports.
 */
import { catalogSchema, type CatalogTable } from "@pe/ducts-domain/catalog";
import { ductCatalogReadingSchema } from "@pe/ducts-contract/duct-catalog";
import { productPathNames } from "@pe/host-contracts/contracts";
import type { Home } from "@pe/host-contracts/homes";
import {
  ContentStore,
  HomeRead,
  Refused,
  type ContentAddress,
  type FeedDeps,
  type HomeRef,
} from "@pe/host-core";
import { Effect, Option } from "effect";
import type { z } from "zod";

const textDecoder = new TextDecoder();

export type CatalogReading = z.infer<typeof ductCatalogReadingSchema>;
/** The catalogs' own contract: a recorded input decodes only if it is still that input. */
export const catalogReading = ductCatalogReadingSchema.strict();

/**
 * Pure POSIX containment check for a catalog table's `source.file` relative to its catalog folder.
 * Refuses absolute paths, backslashes, drive prefixes, and `..` escapes without touching `node:path`.
 */
export function resolveCatalogSourceRelPath(
  catalogPrefix: string,
  sourceFile: string,
): string | null {
  if (
    !sourceFile ||
    sourceFile.includes("\\") ||
    sourceFile.startsWith("/") ||
    /^[A-Za-z]:/.test(sourceFile)
  ) {
    return null;
  }
  const parts: string[] = [];
  for (const segment of sourceFile.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  if (parts.length === 0) return null;
  return `${catalogPrefix}/${parts.join("/")}`;
}

function catalogFolderOf(
  relPath: string,
  rootName: string,
): { folder: string; inside: string } | null {
  const prefix = `${rootName}/`;
  if (!relPath.startsWith(prefix)) return null;
  const rest = relPath.slice(prefix.length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  const folder = rest.slice(0, slash);
  if (folder.startsWith(".")) return null;
  return { folder, inside: rest.slice(slash + 1) };
}

function ingestCatalog(
  home: Pick<HomeRef, "tier">,
  folder: string,
  catalogPrefix: string,
  catalogRelPath: string,
  files: ReadonlySet<string>,
  bytes: Uint8Array,
  tables: Record<string, CatalogTable>,
  duplicates: Set<string>,
  findings: string[],
): void {
  let decodedJson: unknown;
  try {
    decodedJson = JSON.parse(textDecoder.decode(bytes));
  } catch (error) {
    findings.push(`${folder}: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  const parsed = catalogSchema.safeParse(decodedJson);
  if (!parsed.success) {
    findings.push(`${folder}: ${parsed.error.message}`);
    return;
  }
  for (const table of parsed.data.tables) {
    const resolvedSource = resolveCatalogSourceRelPath(catalogPrefix, table.source.file);
    if (!resolvedSource || !files.has(resolvedSource)) {
      findings.push(`${folder}: Source must be a file inside its catalog: ${table.source.file}`);
      return;
    }
  }
  for (const table of parsed.data.tables) {
    if (tables[table.id] || duplicates.has(table.id)) {
      delete tables[table.id];
      duplicates.add(table.id);
      findings.push(`Duplicate catalog table ${table.id}; no table with this id is admitted`);
    } else {
      tables[table.id] = {
        ...table,
        home: { tier: home.tier, file: catalogRelPath },
      };
    }
  }
}

/**
 * Portable Effect reader for duct catalogs over `@pe/host-core`'s `HomeRead`.
 * A table id is unique across every catalog in every home: duplicates admit no table, with a finding.
 */
export const readDuctCatalogsFromHomes = (
  homes: ReadonlyArray<HomeRef>,
): Effect.Effect<CatalogReading, Refused, HomeRead | FeedDeps> =>
  Effect.gen(function* () {
    const homeRead = yield* HomeRead;
    const rootName = productPathNames.catalogsDirectoryName;
    const tables: Record<string, CatalogTable> = Object.create(null);
    const findings: string[] = [];
    const duplicates = new Set<string>();

    for (const home of homes) {
      const under: ContentAddress = {
        tier: home.tier,
        homeId: home.homeId,
        relPath: rootName,
      };
      const listed = yield* homeRead.list(under).pipe(
        Effect.catch((err) => {
          findings.push(`Catalog root (${home.tier}): ${err.message}`);
          return Effect.succeed([]);
        }),
      );
      const byFolder = new Map<string, Set<string>>();
      for (const entry of listed) {
        const parsed = catalogFolderOf(entry.address.relPath, rootName);
        if (!parsed) continue;
        let files = byFolder.get(parsed.folder);
        if (!files) {
          files = new Set<string>();
          byFolder.set(parsed.folder, files);
        }
        files.add(entry.address.relPath);
      }
      for (const folder of [...byFolder.keys()].sort((a, b) => a.localeCompare(b))) {
        const files = byFolder.get(folder)!;
        const catalogPrefix = `${rootName}/${folder}`;
        const catalogRelPath = `${catalogPrefix}/catalog.json`;
        const readResult = yield* homeRead
          .file({ tier: home.tier, homeId: home.homeId, relPath: catalogRelPath })
          .pipe(
            Effect.catch((err) => {
              findings.push(`${folder}: ${err.message}`);
              return Effect.succeed(Option.none());
            }),
          );
        if (Option.isNone(readResult)) {
          findings.push(`${folder}: catalog.json is missing`);
          continue;
        }
        ingestCatalog(
          home,
          folder,
          catalogPrefix,
          catalogRelPath,
          files,
          readResult.value.bytes,
          tables,
          duplicates,
          findings,
        );
      }
    }
    return { tables, findings };
  });

/**
 * Portable Effect reader for duct catalogs directly over `@pe/host-core`'s `ContentStore`.
 */
export const readDuctCatalogsFromContentStore: Effect.Effect<
  CatalogReading,
  Refused,
  ContentStore
> = Effect.gen(function* () {
  const content = yield* ContentStore;
  const homes = yield* content.homes.pipe(
    Effect.mapError(
      (err) =>
        new Refused({
          problem: `home.${err.code}`,
          status: 409,
          message: `Unable to list homes: ${err.code}`,
        }),
    ),
  );
  const rootName = productPathNames.catalogsDirectoryName;
  const tables: Record<string, CatalogTable> = Object.create(null);
  const findings: string[] = [];
  const duplicates = new Set<string>();

  for (const home of homes) {
    const listed = yield* content
      .list({ tier: home.tier, homeId: home.homeId, relPath: rootName })
      .pipe(
        Effect.catch((err) => {
          findings.push(`Catalog root (${home.tier}): ${err.code}`);
          return Effect.succeed([]);
        }),
      );
    const byFolder = new Map<string, Set<string>>();
    for (const entry of listed) {
      const parsed = catalogFolderOf(entry.address.relPath, rootName);
      if (!parsed) continue;
      let files = byFolder.get(parsed.folder);
      if (!files) {
        files = new Set<string>();
        byFolder.set(parsed.folder, files);
      }
      files.add(entry.address.relPath);
    }
    for (const folder of [...byFolder.keys()].sort((a, b) => a.localeCompare(b))) {
      const files = byFolder.get(folder)!;
      const catalogPrefix = `${rootName}/${folder}`;
      const catalogRelPath = `${catalogPrefix}/catalog.json`;
      const file = yield* content
        .read({ tier: home.tier, homeId: home.homeId, relPath: catalogRelPath })
        .pipe(
          Effect.catch((err) => {
            findings.push(`${folder}: ${err.code}`);
            return Effect.succeed(Option.none());
          }),
        );
      if (Option.isNone(file)) {
        findings.push(`${folder}: catalog.json is missing`);
        continue;
      }
      ingestCatalog(
        home,
        folder,
        catalogPrefix,
        catalogRelPath,
        files,
        file.value.bytes,
        tables,
        duplicates,
        findings,
      );
    }
  }
  return { tables, findings };
});

/** Portable async directory source for reading duct catalogs without importing Node builtins. */
export interface CatalogDirectorySource {
  readonly listCatalogFolders: (
    home: Home,
    rootName: string,
  ) => Promise<{ readonly folders: readonly string[]; readonly error?: string }>;
  readonly listFolderFiles: (
    home: Home,
    rootName: string,
    folder: string,
  ) => Promise<ReadonlySet<string>>;
  readonly readFileBytes: (home: Home, relPath: string) => Promise<Uint8Array | null>;
}

/**
 * Portable duct catalog reader over an injected `CatalogDirectorySource`.
 * Shared by the desktop `HomeFiles` registration (`duct-catalogs.ts`) so desktop hosts read real
 * catalog files with zero `node:*` imports inside `@pe/ducts-host`.
 */
export async function readDuctCatalogsFromSource(
  homes: readonly Home[],
  source: CatalogDirectorySource,
): Promise<CatalogReading> {
  const rootName = productPathNames.catalogsDirectoryName;
  const tables: Record<string, CatalogTable> = Object.create(null);
  const findings: string[] = [];
  const duplicates = new Set<string>();

  for (const home of homes) {
    const listed = await source.listCatalogFolders(home, rootName);
    if (listed.error) {
      findings.push(`Catalog root (${home.tier}): ${listed.error}`);
      continue;
    }
    const folders = [...listed.folders]
      .filter((folder) => folder.length > 0 && !folder.startsWith("."))
      .sort((a, b) => a.localeCompare(b));
    for (const folder of folders) {
      const catalogPrefix = `${rootName}/${folder}`;
      const catalogRelPath = `${catalogPrefix}/catalog.json`;
      try {
        const [files, bytes] = await Promise.all([
          source.listFolderFiles(home, rootName, folder),
          source.readFileBytes(home, catalogRelPath),
        ]);
        if (bytes === null) {
          findings.push(`${folder}: catalog.json is missing`);
          continue;
        }
        ingestCatalog(
          home,
          folder,
          catalogPrefix,
          catalogRelPath,
          files,
          bytes,
          tables,
          duplicates,
          findings,
        );
      } catch (error) {
        findings.push(`${folder}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return { tables, findings };
}
