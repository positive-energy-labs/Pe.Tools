import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { PeSqliteError } from "./error.ts";
import type { SqliteMigration } from "./migrate.ts";
import { kv, peDbSchema } from "./pe-db.schema.ts";
import { schemaDdl } from "./schema-ddl.ts";
import { homeWrite } from "./schema-homes.ts";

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

// 0001 shipped this `home_write` (OS paths, content-keyed undo). It is frozen here so the
// migration chain is the same on a fresh database and on an upgraded one; 0004 replaces it.
const legacyHomeWrite0001 = `
CREATE TABLE home_write (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  home TEXT NOT NULL,
  owner TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  prior_sha256 TEXT,
  row_json TEXT NOT NULL CHECK (json_valid(row_json)),
  undone_at TEXT,
  undone_by_json TEXT CHECK (undone_by_json IS NULL OR json_valid(undone_by_json)),
  CHECK ((undone_at IS NULL) = (undone_by_json IS NULL))
) STRICT;
CREATE INDEX home_write_path ON home_write (path, sha256);
`;
const { homeWrite: _current, ...tables0001 } = peDbSchema;

/**
 * The desktop `ContentStore`'s opaque id for a home root (`apps/host/src/local/content-store.ts`
 * mints the same): a hash of tier and resolved root, so no OS path is ever stored.
 */
export const desktopHomeId = (tier: string, root: string) =>
  `home_${createHash("sha256")
    .update(`${tier}\0${resolve(root)}`)
    .digest("hex")
    .slice(0, 16)}`;

type LegacyHomeWrite = {
  seq: number;
  path: string;
  home: string;
  sha256: string;
  prior_sha256: string | null;
  row_json: string;
  undone_at: string | null;
  undone_by_json: string | null;
};
type HomeWriteEvent = {
  tier: string;
  homeId: string;
  relPath: string;
  sha256: string | null;
  priorSha256: string | null;
  atMs: number;
  byJson: string;
  /** Index of the write this restores, in the legacy order. */
  undoOf: LegacyHomeWrite | null;
  legacy: LegacyHomeWrite | null;
};

/**
 * 0004 (ADR 0072 seam 5): `home_write` by logical address, keyed by `seq`. Every legacy row becomes
 * a logical write; a legacy undo (a mark on the row) becomes the restore write it actually was, at
 * its own time, marking the row it undid. A row whose path never sat under its home could not be
 * undone before either and has no logical address, so it is not carried. The table is rebuilt in
 * time order, so `seq` keeps meaning "later".
 */
function migrateHomeWrites(raw: DatabaseSync) {
  const legacy = raw
    .prepare(
      "SELECT seq, path, home, sha256, prior_sha256, row_json, undone_at, undone_by_json FROM home_write ORDER BY seq",
    )
    .all() as unknown as LegacyHomeWrite[];
  raw.exec("DROP INDEX IF EXISTS home_write_path; DROP TABLE home_write;");
  raw.exec(schemaDdl({ homeWrite }, { strict: true }));

  const writes = legacy.flatMap((row): HomeWriteEvent[] => {
    const json = JSON.parse(row.row_json) as { tier?: unknown; by?: unknown; at?: unknown };
    const tier = json.tier;
    const under = relative(row.home, row.path);
    const atMs = typeof json.at === "string" ? Date.parse(json.at) : Number.NaN;
    if (
      (tier !== "user" && tier !== "project" && tier !== "firm") ||
      !under ||
      isAbsolute(under) ||
      under.split(sep)[0] === ".." ||
      resolve(row.home, under) !== resolve(row.path) ||
      !Number.isFinite(atMs)
    )
      return [];
    return [
      {
        tier,
        homeId: desktopHomeId(tier, row.home),
        relPath: under.split(sep).join("/"),
        sha256: row.sha256,
        priorSha256: row.prior_sha256,
        atMs,
        byJson: JSON.stringify(json.by ?? { kind: "human", via: "local" }),
        undoOf: null,
        legacy: row,
      },
    ];
  });
  // Restores go after their own write, before the first later write that happened after them.
  const restores: HomeWriteEvent[] = [];
  const ordered: HomeWriteEvent[] = [];
  const flush = (beforeMs: number) => {
    restores.sort((a, b) => a.atMs - b.atMs);
    while (restores.length && restores[0]!.atMs <= beforeMs) ordered.push(restores.shift()!);
  };
  for (const write of writes) {
    flush(write.atMs);
    ordered.push(write);
    const row = write.legacy!;
    if (row.undone_at === null) continue;
    const undoneMs = Date.parse(row.undone_at);
    restores.push({
      ...write,
      sha256: row.prior_sha256,
      priorSha256: row.sha256,
      atMs: Number.isFinite(undoneMs) ? undoneMs : write.atMs,
      byJson: row.undone_by_json ?? write.byJson,
      undoOf: row,
      legacy: null,
    });
  }
  flush(Number.POSITIVE_INFINITY);

  const insert = raw.prepare(
    `INSERT INTO home_write (tier, home_id, rel_path, sha256, prior_sha256, at_ms, by_json, state, undo_of_seq)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'applied', ?) RETURNING seq`,
  );
  const markUndone = raw.prepare("UPDATE home_write SET undone_by_seq = ? WHERE seq = ?");
  const newSeq = new Map<LegacyHomeWrite, number>();
  for (const event of ordered) {
    const undoOf = event.undoOf === null ? null : (newSeq.get(event.undoOf) ?? null);
    const { seq } = insert.get(
      event.tier,
      event.homeId,
      event.relPath,
      event.sha256,
      event.priorSha256,
      event.atMs,
      event.byJson,
      undoOf,
    ) as { seq: number };
    if (event.legacy) newSeq.set(event.legacy, seq);
    if (undoOf !== null) markUndone.run(seq, undoOf);
  }
}

export const PE_DB_MIGRATIONS: readonly SqliteMigration[] = [
  {
    id: "0001_pe_db",
    sql:
      schemaDdl(tables0001, { strict: true, withoutRowId: [kv] }) +
      legacyHomeWrite0001 +
      initialTriggers,
  },
  {
    id: "0002_native_evidence_and_prune",
    sql: migration0002Sql,
  },
  { id: "0003_retire_host_and_workspace_work", sql: migration0003Sql },
  { id: "0004_home_write_logical_paths", sql: "", upgrade: migrateHomeWrites },
];
