import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { PeSqliteError, toPeSqliteError } from "./error.ts";

export interface SqliteMigration {
  readonly id: string;
  readonly sql: string;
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

type SchemaFingerprintStatus =
  | { readonly kind: "empty" }
  | { readonly kind: "current" }
  | { readonly kind: "mismatch"; readonly reason: string };

const ENSURE_MIGRATIONS_TABLE = `
CREATE TABLE IF NOT EXISTS _pe_migrations (
  id TEXT PRIMARY KEY,
  applied_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS _pe_schema (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  fingerprint TEXT NOT NULL
);
`;

/** Deterministic SHA-256 fingerprint over the ordered migration IDs and DDL SQL. */
function migrationSetFingerprint(migrations: readonly SqliteMigration[]): string {
  const hash = createHash("sha256");
  for (const migration of migrations) {
    hash.update(migration.id);
    hash.update("\0");
    hash.update(migration.sql);
    hash.update("\0");
  }
  return hash.digest("hex");
}

/**
 * Check whether an existing database matches the expected migration IDs and SQL fingerprint.
 * An uninitialized database returns `empty`; any pre-existing schema with retired/missing IDs
 * or a differing SQL fingerprint returns `mismatch`.
 */
export function inspectSchemaFingerprint(
  raw: DatabaseSync,
  migrations: readonly SqliteMigration[],
): SchemaFingerprintStatus {
  const tables = (
    raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[]
  ).map((row) => row.name);
  const userTables = tables.filter((name) => name !== "_pe_migrations" && name !== "_pe_schema");
  if (userTables.length === 0) return { kind: "empty" };
  if (!tables.includes("_pe_migrations")) {
    return { kind: "mismatch", reason: "existing tables present without _pe_migrations" };
  }
  const recorded = (
    raw.prepare("SELECT id FROM _pe_migrations ORDER BY id").all() as { id: string }[]
  ).map((row) => row.id);
  const expectedIds = migrations.map((migration) => migration.id).sort();
  if (
    recorded.length !== expectedIds.length ||
    recorded.some((id, index) => id !== expectedIds[index])
  ) {
    return {
      kind: "mismatch",
      reason: `recorded migrations [${recorded.join(", ")}] do not match expected [${expectedIds.join(", ")}]`,
    };
  }
  if (!tables.includes("_pe_schema")) {
    return { kind: "mismatch", reason: "missing _pe_schema fingerprint table" };
  }
  const stored = raw.prepare("SELECT fingerprint FROM _pe_schema WHERE id = 1").get() as
    | { fingerprint?: unknown }
    | undefined;
  if (stored?.fingerprint !== migrationSetFingerprint(migrations)) {
    return { kind: "mismatch", reason: "stored schema fingerprint does not match current DDL" };
  }
  return { kind: "current" };
}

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
  const recordSchema = raw.prepare(
    "INSERT INTO _pe_schema (id, fingerprint) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET fingerprint = excluded.fingerprint",
  );
  const fingerprint = migrationSetFingerprint(migrations);
  const applied: string[] = [];
  const skipped: string[] = [];

  for (const [index, migration] of migrations.entries()) {
    if (hasMigration.get(migration.id)) {
      skipped.push(migration.id);
      continue;
    }
    const nested = raw.isTransaction;
    const commit = nested ? "RELEASE pe_migration" : "COMMIT";
    raw.exec(nested ? "SAVEPOINT pe_migration" : "BEGIN IMMEDIATE");
    try {
      // A competing opener may have migrated while this connection waited for the lock.
      if (hasMigration.get(migration.id)) {
        raw.exec(commit);
        skipped.push(migration.id);
        continue;
      }
      raw.exec(migration.sql);
      recordStmt.run(migration.id, Date.now());
      if (index === migrations.length - 1) recordSchema.run(fingerprint);
      raw.exec(commit);
      applied.push(migration.id);
    } catch (error) {
      try {
        raw.exec(nested ? "ROLLBACK TO pe_migration; RELEASE pe_migration" : "ROLLBACK");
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
