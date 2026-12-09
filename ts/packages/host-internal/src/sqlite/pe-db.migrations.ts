import type { SqliteMigration } from "./migrate.ts";

/**
 * Hand-reviewed `pe.db` DDL. Every column here matches `pe-db.schema.ts`. Never edit an applied
 * migration: append a new one, and when it rebuilds a table, recreate its triggers in the same
 * migration — `PE_DB_TRIGGERS` is verified after every open, so a dropped trigger refuses to boot.
 */
export const PE_DB_TRIGGERS = [
  "op_attempt_dispatch_sticky",
  "op_attempt_outcome_immutable",
  "command_dispatch_sticky",
] as const;

const init = `
CREATE TABLE host_fact (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (length(kind) > 0),
  run_ref TEXT,
  subject_id INTEGER,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  created_ms INTEGER NOT NULL
) STRICT;
CREATE INDEX host_fact_kind_seq ON host_fact (kind, seq);

CREATE TABLE subject (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (length(kind) > 0),
  scope_key TEXT NOT NULL CHECK (length(scope_key) > 0),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  -- 1: the stored value carries a \`history\` array, held as \`work_edit\` rows.
  history INTEGER NOT NULL CHECK (history IN (0, 1)),
  sink TEXT NOT NULL CHECK (sink IN ('work', 'home-file')),
  doc_json TEXT NOT NULL CHECK (json_valid(doc_json)),
  updated_ms INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX subject_kind_scope ON subject (kind, scope_key);

CREATE TABLE work_edit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subject_id INTEGER NOT NULL REFERENCES subject (id) ON DELETE CASCADE,
  ord INTEGER NOT NULL CHECK (ord >= 0),
  revision INTEGER NOT NULL,
  base INTEGER NOT NULL,
  by TEXT,
  record_json TEXT NOT NULL CHECK (json_valid(record_json))
) STRICT;
CREATE UNIQUE INDEX work_edit_subject_ord ON work_edit (subject_id, ord);

CREATE TABLE work_edit_path (
  edit_id INTEGER NOT NULL REFERENCES work_edit (id) ON DELETE CASCADE,
  path_json TEXT NOT NULL CHECK (json_valid(path_json)),
  PRIMARY KEY (edit_id, path_json)
) STRICT, WITHOUT ROWID;

CREATE TABLE command (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  receipt_id TEXT NOT NULL UNIQUE,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  key TEXT NOT NULL,
  intent_sha TEXT NOT NULL CHECK (length(intent_sha) = 64),
  run_ref TEXT,
  state TEXT NOT NULL CHECK (
    state IN ('running', 'succeeded', 'failed', 'unknown', 'incomplete', 'cancelled', 'refused')
  ),
  dispatched_ms INTEGER,
  receipt_json TEXT NOT NULL CHECK (json_valid(receipt_json)),
  -- The host_fact seq of the first revision: the journal's admission order.
  first_seq INTEGER NOT NULL,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  -- ADR 0050: a refusal proves nothing ran, so it can never follow a dispatch.
  CHECK (state <> 'refused' OR dispatched_ms IS NULL)
) STRICT;
CREATE INDEX command_state ON command (state);

CREATE TABLE op_attempt (
  command_id TEXT NOT NULL REFERENCES command (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  ord INTEGER NOT NULL CHECK (ord >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('native', 'file', 'publication')),
  op_key TEXT NOT NULL,
  incarnation TEXT NOT NULL,
  open_fence TEXT CHECK (open_fence IS NULL OR json_valid(open_fence)),
  state TEXT NOT NULL CHECK (
    state IN ('pending', 'dispatched', 'open', 'succeeded', 'failed', 'cancelled', 'refused', 'unknown')
  ),
  dispatched_ms INTEGER,
  evidence_sha TEXT CHECK (evidence_sha IS NULL OR length(evidence_sha) = 64),
  PRIMARY KEY (command_id, id),
  CHECK (state <> 'refused' OR dispatched_ms IS NULL),
  -- A dispatched attempt is open until evidence settles it; an undispatched one never is.
  CHECK (state NOT IN ('dispatched', 'open') OR dispatched_ms IS NOT NULL),
  -- A native outcome is only ever what the SDK's evidence says.
  CHECK (kind <> 'native' OR state NOT IN ('succeeded', 'failed') OR evidence_sha IS NOT NULL)
) STRICT;
CREATE INDEX op_attempt_state ON op_attempt (state);

-- Once dispatched, an attempt stays dispatched: its dispatch time never clears or moves.
CREATE TRIGGER op_attempt_dispatch_sticky
BEFORE UPDATE OF dispatched_ms ON op_attempt
WHEN OLD.dispatched_ms IS NOT NULL AND NEW.dispatched_ms IS NOT OLD.dispatched_ms
BEGIN
  SELECT RAISE(ABORT, 'op_attempt_dispatch_sticky: a dispatched attempt keeps its dispatch time');
END;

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

CREATE TRIGGER command_dispatch_sticky
BEFORE UPDATE OF dispatched_ms ON command
WHEN OLD.dispatched_ms IS NOT NULL AND NEW.dispatched_ms IS NULL
BEGIN
  SELECT RAISE(ABORT, 'command_dispatch_sticky: a dispatched command stays dispatched');
END;

CREATE TABLE command_claim (
  command_id TEXT NOT NULL REFERENCES command (id) ON DELETE CASCADE,
  ord INTEGER NOT NULL,
  kind TEXT NOT NULL,
  claim_json TEXT NOT NULL CHECK (json_valid(claim_json)),
  PRIMARY KEY (command_id, ord)
) STRICT, WITHOUT ROWID;

CREATE TABLE command_consumes (
  command_id TEXT NOT NULL REFERENCES command (id) ON DELETE CASCADE,
  ord INTEGER NOT NULL,
  kind TEXT NOT NULL,
  consumed_json TEXT NOT NULL CHECK (json_valid(consumed_json)),
  PRIMARY KEY (command_id, ord)
) STRICT, WITHOUT ROWID;

CREATE TABLE document_lineage (
  lineage_id TEXT PRIMARY KEY,
  landed_ms INTEGER NOT NULL,
  settled_ms INTEGER
) STRICT;

CREATE TABLE place (
  document_key TEXT PRIMARY KEY,
  title TEXT,
  path TEXT,
  lifetime TEXT,
  updated_ms INTEGER NOT NULL
) STRICT;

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

CREATE TABLE kv (
  ns TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (ns, key)
) STRICT, WITHOUT ROWID;
-- One opaque id names one local identity: a second key for the same id is refused.
CREATE UNIQUE INDEX kv_opaque_value ON kv (value) WHERE ns = 'opaque';
`;

export const PE_DB_MIGRATIONS: readonly SqliteMigration[] = [{ id: "0001_pe_db", sql: init }];
