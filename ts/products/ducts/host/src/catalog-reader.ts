import { catalogSchema, type CatalogTable } from "@pe/ducts-domain/catalog";
import type { ductCatalogReadingSchema } from "@pe/ducts-contract/duct-catalog";
import { productPathNames } from "@pe/host-contracts/contracts";
import {
  type HomeRead,
  type ContentFolder,
  type FeedDeps,
  type Refused,
  type SettingTier,
} from "@pe/host-core";
import { Effect } from "effect";
import type { z } from "zod";

export type CatalogReading = z.infer<typeof ductCatalogReadingSchema>;

/**
 * Pure POSIX containment check for a catalog table's `source.file` relative to its catalog folder.
 * Refuses absolute paths, backslashes, drive prefixes, and `..` escapes without touching `node:path`.
 */
function sourcePath(sourceFile: string): string | null {
  if (
    !sourceFile ||
    sourceFile.includes("\0") ||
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
  return parts.join("/");
}

const readFolder = Effect.fn("Ducts.readCatalog")(function* (
  folder: ContentFolder<Refused, FeedDeps>,
) {
  const bytes = yield* folder.read("catalog.json");
  if (!bytes) return "catalog.json is missing";
  const parsed = yield* Effect.result(
    Effect.try({
      try: () => catalogSchema.parse(JSON.parse(new TextDecoder().decode(bytes))),
      catch: (error) => (error instanceof Error ? error.message : String(error)),
    }),
  );
  if (parsed._tag === "Failure") return parsed.failure;
  const { tables } = parsed.success;
  for (const file of new Set(tables.map((t) => t.source.file))) {
    const path = sourcePath(file);
    if (!path || !(yield* folder.has(path)))
      return `Source must be a file inside its catalog: ${file}`;
  }
  return tables;
});

/** One request's resolved tiers, including project homes with no settings file. */
export const readDuctCatalogs = (
  homes: HomeRead["Service"],
  tiers: readonly SettingTier[],
): Effect.Effect<CatalogReading, never, FeedDeps> =>
  Effect.gen(function* () {
    const relPath = productPathNames.catalogsDirectoryName;
    const tables: Record<string, CatalogTable> = Object.create(null);
    const findings: string[] = [];
    const duplicates = new Set<string>();
    for (const { home } of tiers) {
      const { tier, homeId } = home;
      const dirs = yield* homes.folders({ tier, homeId, relPath }).pipe(
        Effect.catch((error) => {
          findings.push(`Catalog root (${tier}): ${error.message}`);
          return Effect.succeed([]);
        }),
      );
      for (const folder of [...dirs].sort((a, b) => a.name.localeCompare(b.name))) {
        if (folder.name.startsWith(".")) continue;
        const result = yield* readFolder(folder).pipe(
          Effect.catch((error) => Effect.succeed(error.message)),
        );
        if (typeof result === "string") {
          findings.push(`${folder.name}: ${result}`);
          continue;
        }
        const file = `${relPath}/${folder.name}/catalog.json`;
        for (const table of result) {
          if (tables[table.id] || duplicates.has(table.id)) {
            delete tables[table.id];
            duplicates.add(table.id);
            findings.push(`Duplicate catalog table ${table.id}; no table with this id is admitted`);
          } else {
            tables[table.id] = { ...table, home: { tier, file } };
          }
        }
      }
    }
    return { tables, findings };
  });
