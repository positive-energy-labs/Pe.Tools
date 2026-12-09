import type { DatabaseSync } from "node:sqlite";
import { PeSqliteError, toPeSqliteError } from "./error.ts";

export interface SqliteMigration {
  readonly id: string;
  readonly sql: string;
  readonly upgrade?: (raw: DatabaseSync) => void;
}

export interface ApplyMigrationsOptions {
  /**
   * Trigger names that MUST exist in `sqlite_master` after migrations complete.
   * Guards against SQLite table-rebuild migrations silently dropping triggers.
   */
  readonly expectedTriggers?: readonly string[];
}

export interface ApplyMigrationsResult {
  readonly applied: readonly string[];
  readonly skipped: readonly string[];
}

const ENSURE_MIGRATIONS_TABLE = `
CREATE TABLE IF NOT EXISTS _pe_migrations (
  id TEXT PRIMARY KEY,
  applied_ms INTEGER NOT NULL
);
`;

/**
 * Apply embedded SQL migrations idempotently via `_pe_migrations`, running each
 * pending migration inside a `BEGIN IMMEDIATE ... COMMIT` transaction, then
 * verify that every expected trigger is present in `sqlite_master`.
 */
export function applyEmbeddedMigrations(
  raw: DatabaseSync,
  migrations: readonly SqliteMigration[],
  options?: ApplyMigrationsOptions,
): ApplyMigrationsResult {
  const seenIds = new Set<string>();
  for (const migration of migrations) {
    if (seenIds.has(migration.id)) {
      throw new PeSqliteError({
        operation: `migrate:${migration.id}`,
        code: "SQLITE_MIGRATION_DUPLICATE",
        constraint: null,
        message: `Duplicate embedded migration id "${migration.id}".`,
      });
    }
    seenIds.add(migration.id);
  }

  try {
    raw.exec(ENSURE_MIGRATIONS_TABLE);
  } catch (error) {
    throw toPeSqliteError("migrate:init", error);
  }

  const hasMigration = raw.prepare("SELECT 1 FROM _pe_migrations WHERE id = ?");
  const recordStmt = raw.prepare("INSERT INTO _pe_migrations (id, applied_ms) VALUES (?, ?)");
  const applied: string[] = [];
  const skipped: string[] = [];

  for (const migration of migrations) {
    if (hasMigration.get(migration.id)) {
      skipped.push(migration.id);
      continue;
    }
    raw.exec("BEGIN IMMEDIATE");
    try {
      // A competing opener may have migrated while this connection waited for the lock.
      if (hasMigration.get(migration.id)) {
        raw.exec("COMMIT");
        skipped.push(migration.id);
        continue;
      }
      raw.exec(migration.sql);
      migration.upgrade?.(raw);
      recordStmt.run(migration.id, Date.now());
      raw.exec("COMMIT");
      applied.push(migration.id);
    } catch (error) {
      try {
        raw.exec("ROLLBACK");
      } catch {
        // Preserve the primary migration failure.
      }
      throw toPeSqliteError(`migrate:${migration.id}`, error);
    }
  }

  const expectedTriggers = options?.expectedTriggers;
  if (expectedTriggers && expectedTriggers.length > 0) {
    const rows = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all();
    const present = new Set(rows.map((row) => String(row.name ?? "")));
    const missing = expectedTriggers.filter((name) => !present.has(name));
    if (missing.length > 0) {
      throw new PeSqliteError({
        operation: "migrate:verify-triggers",
        code: "SQLITE_TRIGGER_MISSING",
        constraint: null,
        message: `Missing expected SQLite trigger(s) after migration: ${missing.join(", ")}`,
      });
    }
  }

  return { applied, skipped };
}
