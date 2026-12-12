import type { DatabaseSync } from "node:sqlite";
import { PeSqliteError } from "./error.ts";
import type { SqliteMigration } from "./migrate.ts";
import { kv, peDbSchema } from "./pe-db.schema.ts";
import { schemaDdl } from "./schema-ddl.ts";

export const PE_DB_TRIGGERS = [
  "op_attempt_dispatch_sticky",
  "op_attempt_outcome_immutable",
  "op_attempt_native_cancelled_evidence_insert",
  "op_attempt_native_cancelled_evidence_update",
  "command_dispatch_sticky",
] as const;

/**
 * Unreleased dev-branch migration IDs that never shipped on `main` (12b020395 only shipped
 * `0001_pe_db`). A database carrying any of these IDs is a disposable dev DB and refuses to boot
 * with a plain dev-reset message (P29-CONTRACT.md v3 AMENDMENT).
 */
const RETIRED_DEV_PE_DB_MIGRATIONS = [
  "0002_prune_shadow_tables",
  "0003_native_evidence",
  "0004_native_evidence_triggers",
] as const;

/** Fail fast if `pe.db` recorded any unreleased dev migration ID. */
export function assertNoRetiredDevMigrations(
  raw: DatabaseSync,
  dbPath: string,
  fencePath: string,
): void {
  const hasTable = raw
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_pe_migrations'")
    .get();
  if (!hasTable) return;
  const placeholders = RETIRED_DEV_PE_DB_MIGRATIONS.map(() => "?").join(", ");
  const found = (
    raw
      .prepare(`SELECT id FROM _pe_migrations WHERE id IN (${placeholders}) ORDER BY id`)
      .all(...RETIRED_DEV_PE_DB_MIGRATIONS) as { id: string }[]
  ).map((row) => row.id);
  if (found.length > 0) {
    throw new PeSqliteError({
      operation: "migrate:retired-dev-check",
      code: "SQLITE_MIGRATION_DEV_RESET_REQUIRED",
      constraint: null,
      message: `pe.db at ${dbPath} was created by an unreleased development build (${found.join(", ")}). Reset this dev database while the host is stopped by deleting ${dbPath} (and its -wal and -shm siblings) and the discard fence file ${fencePath}.`,
    });
  }
}

const outcomeTrigger0001 = `
-- A native outcome settled with evidence is final: no later write changes its state or evidence.
CREATE TRIGGER op_attempt_outcome_immutable
BEFORE UPDATE ON op_attempt
WHEN OLD.kind = 'native'
  AND OLD.state IN ('succeeded', 'failed')
  AND OLD.evidence_sha IS NOT NULL
  AND (NEW.state IS NOT OLD.state OR NEW.evidence_sha IS NOT OLD.evidence_sha)
BEGIN
  SELECT RAISE(ABORT, 'op_attempt_outcome_immutable: a settled native outcome is final');
END;
`;

const initialTriggers = `
-- Once dispatched, an attempt stays dispatched: its dispatch time never clears or moves.
CREATE TRIGGER op_attempt_dispatch_sticky
BEFORE UPDATE OF dispatched_ms ON op_attempt
WHEN OLD.dispatched_ms IS NOT NULL AND NEW.dispatched_ms IS NOT OLD.dispatched_ms
BEGIN
  SELECT RAISE(ABORT, 'op_attempt_dispatch_sticky: a dispatched attempt keeps its dispatch time');
END;

${outcomeTrigger0001}
CREATE TRIGGER command_dispatch_sticky
BEFORE UPDATE OF dispatched_ms ON command
WHEN OLD.dispatched_ms IS NOT NULL AND NEW.dispatched_ms IS NULL
BEGIN
  SELECT RAISE(ABORT, 'command_dispatch_sticky: a dispatched command stays dispatched');
END;
`;

// One forward migration after released 0001_pe_db (P29-CONTRACT.md v3 AMENDMENT):
// - drops the four write-only shadow tables;
// - enforces non-null evidence_sha on NEW dispatched native cancelled inserts/updates while
//   allowing sibling upserts on legacy cancelled rows with NULL evidence_sha;
// - extends op_attempt_outcome_immutable to cancelled rows that have evidence_sha;
// - NEVER rewrites, downgrades, or synthesizes any historical row.
const migration0002Sql = `
DROP TABLE IF EXISTS command_claim;
DROP TABLE IF EXISTS command_consumes;
DROP TABLE IF EXISTS work_edit_path;
DROP TABLE IF EXISTS place;

DROP TRIGGER IF EXISTS op_attempt_native_cancelled_evidence_insert;
CREATE TRIGGER op_attempt_native_cancelled_evidence_insert
BEFORE INSERT ON op_attempt
WHEN NEW.kind = 'native'
  AND NEW.state = 'cancelled'
  AND NEW.dispatched_ms IS NOT NULL
  AND NEW.evidence_sha IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM op_attempt
    WHERE command_id = NEW.command_id
      AND id = NEW.id
      AND state = 'cancelled'
      AND evidence_sha IS NULL
  )
BEGIN
  SELECT RAISE(ABORT, 'op_attempt_native_cancelled_evidence: a dispatched cancelled native outcome requires evidence');
END;

DROP TRIGGER IF EXISTS op_attempt_native_cancelled_evidence_update;
CREATE TRIGGER op_attempt_native_cancelled_evidence_update
BEFORE UPDATE ON op_attempt
WHEN NEW.kind = 'native'
  AND NEW.state = 'cancelled'
  AND NEW.dispatched_ms IS NOT NULL
  AND NEW.evidence_sha IS NULL
  AND NOT (OLD.state = 'cancelled' AND OLD.evidence_sha IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'op_attempt_native_cancelled_evidence: a dispatched cancelled native outcome requires evidence');
END;

DROP TRIGGER IF EXISTS op_attempt_outcome_immutable;
CREATE TRIGGER op_attempt_outcome_immutable
BEFORE UPDATE ON op_attempt
WHEN OLD.kind = 'native'
  AND OLD.state IN ('succeeded', 'failed', 'cancelled')
  AND OLD.evidence_sha IS NOT NULL
  AND (NEW.state IS NOT OLD.state OR NEW.evidence_sha IS NOT OLD.evidence_sha)
BEGIN
  SELECT RAISE(ABORT, 'op_attempt_outcome_immutable: a settled native outcome is final');
END;
`;

// ADR 0065 keeps rejected rows in place with no migration; ADR 0071 departs from that once, for
// Work. The retired host (`<route>/target:`) and named-workspace (`<route>/workspace:<id>`) keys
// no longer decode as any Work (`parseWorkKey`), so nothing would ever replace them: this reset
// deletes them (their `work_edit` rows cascade). Keys are anchored on their own route, so a
// document key that merely contains "/workspace:" is untouched. File Work is a home file's sink.
const migration0003Sql = `
DELETE FROM subject
WHERE scope_key = kind || '/target:'
   OR substr(scope_key, 1, length(kind) + 11) = kind || '/workspace:';
UPDATE subject SET sink = 'home-file' WHERE substr(scope_key, 1, 5) = 'file:';
`;

export const PE_DB_MIGRATIONS: readonly SqliteMigration[] = [
  {
    id: "0001_pe_db",
    sql: schemaDdl(peDbSchema, { strict: true, withoutRowId: [kv] }) + initialTriggers,
  },
  {
    id: "0002_native_evidence_and_prune",
    sql: migration0002Sql,
  },
  { id: "0003_retire_host_and_workspace_work", sql: migration0003Sql },
  // Reserved next: 0004_home_write_logical_paths. Register it with the home-write schema change.
];
