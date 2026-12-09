import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const modelLine = sqliteTable("model_line", {
  id: text("id").primaryKey(),
  documentKey: text("document_key").notNull(),
  title: text("title").notNull(),
  path: text("path"),
  createdMs: integer("created_ms").notNull(),
  updatedMs: integer("updated_ms").notNull(),
});

export const modelVersion = sqliteTable(
  "model_version",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    lineId: text("line_id")
      .notNull()
      .references(() => modelLine.id, { onDelete: "cascade" }),
    docVersionGuid: text("doc_version_guid").notNull(),
    numberOfSaves: integer("number_of_saves").notNull(),
    hasUnsavedChanges: integer("has_unsaved_changes").notNull().default(0),
    digestSha: text("digest_sha").notNull(),
    rowCount: integer("row_count").notNull(),
    ingestedMs: integer("ingested_ms").notNull(),
  },
  (table) => [
    uniqueIndex("idx_model_version_line_sha").on(table.lineId, table.digestSha),
    index("idx_model_version_line_saves").on(table.lineId, table.numberOfSaves, table.id),
  ],
);

export const elementSpan = sqliteTable(
  "element_span",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    lineId: text("line_id")
      .notNull()
      .references(() => modelLine.id, { onDelete: "cascade" }),
    uniqueId: text("unique_id").notNull(),
    elementId: integer("element_id").notNull(),
    versionGuid: text("version_guid").notNull(),
    categoryId: integer("category_id"),
    minX: real("min_x"),
    minY: real("min_y"),
    minZ: real("min_z"),
    maxX: real("max_x"),
    maxY: real("max_y"),
    maxZ: real("max_z"),
    openVersionId: integer("open_version_id")
      .notNull()
      .references(() => modelVersion.id, { onDelete: "cascade" }),
    closeVersionId: integer("close_version_id"),
  },
  (table) => [
    index("idx_element_span_open").on(table.lineId, table.openVersionId),
    index("idx_element_span_close").on(table.lineId, table.closeVersionId),
    index("idx_element_span_uid").on(table.lineId, table.uniqueId, table.closeVersionId),
  ],
);

export const spatialRow = sqliteTable(
  "spatial_row",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    snapshotId: text("snapshot_id").notNull(),
    instanceUid: text("instance_uid").notNull().default(""),
    uniqueId: text("unique_id").notNull(),
    elementId: integer("element_id").notNull(),
    categoryId: integer("category_id"),
    name: text("name").notNull().default(""),
    minX: real("min_x").notNull(),
    maxX: real("max_x").notNull(),
    minY: real("min_y").notNull(),
    maxY: real("max_y").notNull(),
    minZ: real("min_z").notNull(),
    maxZ: real("max_z").notNull(),
  },
  (table) => [
    uniqueIndex("idx_spatial_row_identity").on(table.snapshotId, table.instanceUid, table.uniqueId),
    index("idx_spatial_row_snapshot").on(table.snapshotId),
  ],
);

export const reading = sqliteTable(
  "reading",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    scopeKey: text("scope_key").notNull(),
    documentKey: text("document_key"),
    filterKey: text("filter_key"),
    blobSha: text("blob_sha"),
    state: text("state").notNull().default("ready"),
    pointerSlot: text("pointer_slot"),
    capturedAt: text("captured_at").notNull(),
    completedAt: text("completed_at").notNull(),
    metadataJson: text("metadata_json").notNull().default("{}"),
  },
  (table) => [
    index("idx_reading_kind_scope").on(table.kind, table.scopeKey, table.completedAt),
    index("idx_reading_kind_doc_filter").on(table.kind, table.documentKey, table.filterKey),
    index("idx_reading_pointer").on(table.kind, table.scopeKey, table.pointerSlot),
  ],
);

export const readingElement = sqliteTable(
  "reading_element",
  {
    readingId: text("reading_id")
      .notNull()
      .references(() => reading.id, { onDelete: "cascade" }),
    uniqueId: text("unique_id").notNull(),
    elementId: integer("element_id"),
    paramHash: text("param_hash"),
  },
  (table) => [
    primaryKey({ columns: [table.readingId, table.uniqueId] }),
    index("idx_reading_element_uid").on(table.uniqueId),
  ],
);

export const docChange = sqliteTable(
  "doc_change",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    documentKey: text("document_key").notNull(),
    changeKind: text("change_kind").notNull(),
    uniqueId: text("unique_id"),
    elementId: integer("element_id"),
    oldMinX: real("old_min_x"),
    oldMinY: real("old_min_y"),
    oldMinZ: real("old_min_z"),
    oldMaxX: real("old_max_x"),
    oldMaxY: real("old_max_y"),
    oldMaxZ: real("old_max_z"),
    newMinX: real("new_min_x"),
    newMinY: real("new_min_y"),
    newMinZ: real("new_min_z"),
    newMaxX: real("new_max_x"),
    newMaxY: real("new_max_y"),
    newMaxZ: real("new_max_z"),
    paramKey: text("param_key"),
    valueHash: text("value_hash"),
    epoch: integer("epoch").notNull().default(0),
    atMs: integer("at_ms").notNull(),
  },
  (table) => [index("idx_doc_change_doc_seq").on(table.documentKey, table.seq)],
);

export const job = sqliteTable(
  "job",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    documentKey: text("document_key").notNull(),
    cacheKey: text("cache_key").notNull(),
    state: text("state").notNull(),
    deterministic: integer("deterministic").notNull().default(1),
    resultBlobSha: text("result_blob_sha"),
    createdMs: integer("created_ms").notNull(),
    updatedMs: integer("updated_ms").notNull(),
  },
  (table) => [
    index("idx_job_doc_state").on(table.documentKey, table.state, table.kind),
    index("idx_job_cache").on(table.documentKey, table.cacheKey, table.kind, table.state),
  ],
);

export const jobDep = sqliteTable(
  "job_dep",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    jobId: text("job_id")
      .notNull()
      .references(() => job.id, { onDelete: "cascade" }),
    predicate: text("predicate").notNull(),
    targetKey: text("target_key").notNull(),
    expectedHash: text("expected_hash"),
    snapshotId: text("snapshot_id"),
    minX: real("min_x"),
    minY: real("min_y"),
    minZ: real("min_z"),
    maxX: real("max_x"),
    maxY: real("max_y"),
    maxZ: real("max_z"),
  },
  (table) => [index("idx_job_dep_job").on(table.jobId)],
);

export const depState = sqliteTable(
  "dep_state",
  {
    documentKey: text("document_key").notNull(),
    predicate: text("predicate").notNull(),
    targetKey: text("target_key").notNull(),
    currentHash: text("current_hash"),
    existsFlag: integer("exists_flag"),
    epoch: integer("epoch").notNull().default(0),
    updatedMs: integer("updated_ms").notNull(),
  },
  (table) => [primaryKey({ columns: [table.documentKey, table.predicate, table.targetKey] })],
);

export const blob = sqliteTable("blob", {
  sha256: text("sha256").primaryKey(),
  kind: text("kind").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  createdMs: integer("created_ms").notNull(),
  lastSeenMs: integer("last_seen_ms").notNull(),
});

export const cacheDbSchema = {
  modelLine,
  modelVersion,
  elementSpan,
  spatialRow,
  reading,
  readingElement,
  docChange,
  job,
  jobDep,
  depState,
  blob,
};
