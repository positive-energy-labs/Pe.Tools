import { rmSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { CasObjectKind } from "../cas/index.ts";
import { CACHE_DB_MIGRATIONS } from "./cache-db.migrations.ts";
import { blob } from "./cache-db.schema.ts";
import { applyEmbeddedMigrations, inspectSchemaFingerprint } from "./migrate.ts";
import { openSqliteDatabase, type DrizzleDb, type OpenedSqliteDatabase } from "./open.ts";

const cacheConnections = new WeakMap<DatabaseSync, DrizzleDb>();

/** Blob inventory shares the cache connection and participates in the caller's transaction. */
export function recordBlobRow(
  raw: DatabaseSync,
  sha256: string,
  kind: CasObjectKind,
  sizeBytes: number,
  nowMs = Date.now(),
): void {
  const db = cacheConnections.get(raw);
  if (!db) throw Error("Blob inventory requires an open cache.db connection");
  db.insert(blob)
    .values({ sha256, kind, sizeBytes, createdMs: nowMs, lastSeenMs: nowMs })
    .onConflictDoUpdate({ target: blob.sha256, set: { lastSeenMs: nowMs } })
    .run();
}

/**
 * Open the derived, WAL-backed reading and blob inventory.
 * Because `cache.db` is rebuildable, any schema/migration mismatch wipes and recreates it cleanly.
 */
export function openCacheDbSync(dbPath: string): OpenedSqliteDatabase {
  let opened = openSqliteDatabase({ path: dbPath, synchronous: "NORMAL" });
  try {
    if (inspectSchemaFingerprint(opened.raw, CACHE_DB_MIGRATIONS).kind === "mismatch") {
      opened.close();
      if (dbPath !== ":memory:") {
        for (const suffix of ["", "-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
      }
      opened = openSqliteDatabase({ path: dbPath, synchronous: "NORMAL" });
    }
    applyEmbeddedMigrations(opened.raw, CACHE_DB_MIGRATIONS);
    cacheConnections.set(opened.raw, opened.db);
    return opened;
  } catch (error) {
    opened.close();
    throw error;
  }
}
