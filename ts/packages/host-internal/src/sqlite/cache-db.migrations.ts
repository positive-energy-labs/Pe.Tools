import type { SqliteMigration } from "./migrate.ts";

/**
 * Triggers that MUST exist in `sqlite_master` after `cache.db` migrations run.
 * Verified automatically by `applyEmbeddedMigrations`.
 */
export const CACHE_DB_EXPECTED_TRIGGERS: readonly string[] = ["trg_spatial_row_ad"];

/**
 * Hand-reviewed embedded SQL migrations for derived local `cache.db`
 * (`WAL`, `synchronous=NORMAL`, rebuildable over immutable CAS blobs).
 */
export const CACHE_DB_MIGRATIONS: readonly SqliteMigration[] = [
  {
    id: "0001_cache_db_initial",
    sql: `
CREATE TABLE model_line (
  id TEXT PRIMARY KEY,
  document_key TEXT NOT NULL,
  title TEXT NOT NULL,
  path TEXT,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL
);

CREATE TABLE model_version (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  line_id TEXT NOT NULL REFERENCES model_line(id) ON DELETE CASCADE,
  doc_version_guid TEXT NOT NULL,
  number_of_saves INTEGER NOT NULL,
  has_unsaved_changes INTEGER NOT NULL DEFAULT 0,
  digest_sha TEXT NOT NULL,
  row_count INTEGER NOT NULL,
  ingested_ms INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_model_version_line_sha ON model_version(line_id, digest_sha);
CREATE INDEX idx_model_version_line_saves ON model_version(line_id, number_of_saves, id);

CREATE TABLE element_span (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  line_id TEXT NOT NULL REFERENCES model_line(id) ON DELETE CASCADE,
  unique_id TEXT NOT NULL,
  element_id INTEGER NOT NULL,
  version_guid TEXT NOT NULL,
  category_id INTEGER,
  min_x REAL,
  min_y REAL,
  min_z REAL,
  max_x REAL,
  max_y REAL,
  max_z REAL,
  open_version_id INTEGER NOT NULL REFERENCES model_version(id) ON DELETE CASCADE,
  close_version_id INTEGER
);
CREATE INDEX idx_element_span_live ON element_span(line_id, unique_id) WHERE close_version_id IS NULL;
CREATE INDEX idx_element_span_open ON element_span(line_id, open_version_id);
CREATE INDEX idx_element_span_close ON element_span(line_id, close_version_id);
CREATE INDEX idx_element_span_uid ON element_span(line_id, unique_id, close_version_id);

CREATE TABLE spatial_row (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  snapshot_id TEXT NOT NULL,
  instance_uid TEXT NOT NULL DEFAULT '',
  unique_id TEXT NOT NULL,
  element_id INTEGER NOT NULL,
  category_id INTEGER,
  name TEXT NOT NULL DEFAULT '',
  min_x REAL NOT NULL,
  max_x REAL NOT NULL,
  min_y REAL NOT NULL,
  max_y REAL NOT NULL,
  min_z REAL NOT NULL,
  max_z REAL NOT NULL
);
CREATE UNIQUE INDEX idx_spatial_row_identity ON spatial_row(snapshot_id, instance_uid, unique_id);
CREATE INDEX idx_spatial_row_snapshot ON spatial_row(snapshot_id);

CREATE VIRTUAL TABLE spatial_rtree USING rtree(
  id,
  min_x, max_x,
  min_y, max_y,
  min_z, max_z
);

CREATE TRIGGER trg_spatial_row_ad AFTER DELETE ON spatial_row BEGIN
  DELETE FROM spatial_rtree WHERE id = OLD.id;
END;

CREATE VIRTUAL TABLE element_fts USING fts5(
  unique_id UNINDEXED,
  snapshot_id UNINDEXED,
  title,
  category,
  detail
);

CREATE TABLE reading (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  document_key TEXT,
  filter_key TEXT,
  blob_sha TEXT,
  state TEXT NOT NULL DEFAULT 'ready',
  pointer_slot TEXT,
  captured_at TEXT NOT NULL,
  completed_at TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX idx_reading_kind_scope ON reading(kind, scope_key, completed_at);
CREATE INDEX idx_reading_kind_doc_filter ON reading(kind, document_key, filter_key);
CREATE INDEX idx_reading_pointer ON reading(kind, scope_key, pointer_slot);

CREATE TABLE reading_element (
  reading_id TEXT NOT NULL REFERENCES reading(id) ON DELETE CASCADE,
  unique_id TEXT NOT NULL,
  element_id INTEGER,
  param_hash TEXT,
  PRIMARY KEY (reading_id, unique_id)
);
CREATE INDEX idx_reading_element_uid ON reading_element(unique_id);

CREATE TABLE doc_change (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  document_key TEXT NOT NULL,
  change_kind TEXT NOT NULL,
  unique_id TEXT,
  element_id INTEGER,
  old_min_x REAL,
  old_min_y REAL,
  old_min_z REAL,
  old_max_x REAL,
  old_max_y REAL,
  old_max_z REAL,
  new_min_x REAL,
  new_min_y REAL,
  new_min_z REAL,
  new_max_x REAL,
  new_max_y REAL,
  new_max_z REAL,
  param_key TEXT,
  value_hash TEXT,
  epoch INTEGER NOT NULL DEFAULT 0,
  at_ms INTEGER NOT NULL
);
CREATE INDEX idx_doc_change_doc_seq ON doc_change(document_key, seq);

CREATE TABLE job (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('read', 'calc', 'write')),
  document_key TEXT NOT NULL,
  cache_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'completed', 'superseded', 'failed')),
  deterministic INTEGER NOT NULL DEFAULT 1,
  result_blob_sha TEXT,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL
);
CREATE INDEX idx_job_doc_state ON job(document_key, state, kind);
CREATE INDEX idx_job_cache ON job(document_key, cache_key, kind, state);

CREATE TABLE job_dep (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL REFERENCES job(id) ON DELETE CASCADE,
  predicate TEXT NOT NULL CHECK (predicate IN ('value', 'members', 'exists', 'epoch')),
  target_key TEXT NOT NULL,
  expected_hash TEXT,
  snapshot_id TEXT,
  min_x REAL,
  min_y REAL,
  min_z REAL,
  max_x REAL,
  max_y REAL,
  max_z REAL
);
CREATE INDEX idx_job_dep_job ON job_dep(job_id);

CREATE TABLE dep_state (
  document_key TEXT NOT NULL,
  predicate TEXT NOT NULL CHECK (predicate IN ('value', 'members', 'exists', 'epoch')),
  target_key TEXT NOT NULL,
  current_hash TEXT,
  exists_flag INTEGER,
  epoch INTEGER NOT NULL DEFAULT 0,
  updated_ms INTEGER NOT NULL,
  PRIMARY KEY (document_key, predicate, target_key)
);

CREATE TABLE blob (
  sha256 TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_ms INTEGER NOT NULL,
  last_seen_ms INTEGER NOT NULL
);
`,
  },
];
