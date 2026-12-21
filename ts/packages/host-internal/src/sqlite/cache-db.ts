import { rmSync } from "node:fs";
import { CACHE_DB_MIGRATIONS } from "./cache-db.migrations.ts";
import { applyEmbeddedMigrations, inspectSchemaFingerprint } from "./migrate.ts";
import { openSqliteDatabase, type OpenedSqliteDatabase } from "./open.ts";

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
    return opened;
  } catch (error) {
    opened.close();
    throw error;
  }
}
