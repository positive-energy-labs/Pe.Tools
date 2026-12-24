import {
  index,
  integer,
  primaryKey,
  uniqueIndex,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

export const cacheReading = sqliteTable(
  "reading",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    id: text("id").notNull().unique(),
    observationId: text("observation_id"),
    kind: text("kind").notNull(),
    scopeKey: text("scope_key"),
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
    uniqueIndex("idx_reading_observation").on(table.kind, table.observationId),
    index("idx_reading_recent").on(table.kind, table.scopeKey, table.seq),
    index("idx_reading_kind_scope").on(table.kind, table.scopeKey, table.completedAt),
    index("idx_reading_kind_doc_filter").on(table.kind, table.documentKey, table.filterKey),
    index("idx_reading_pointer").on(table.kind, table.scopeKey, table.pointerSlot),
    index("idx_reading_kind_slot").on(table.kind, table.pointerSlot),
  ],
);

export const cacheBlob = sqliteTable("blob", {
  sha256: text("sha256").primaryKey(),
  kind: text("kind").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  createdMs: integer("created_ms").notNull(),
  lastSeenMs: integer("last_seen_ms").notNull(),
});

export const cacheKv = sqliteTable(
  "kv",
  {
    ns: text("ns").notNull(),
    key: text("key").notNull(),
    value: text("value").notNull(),
  },
  (table) => [primaryKey({ columns: [table.ns, table.key] })],
);

export const cacheDecision = sqliteTable(
  "decision",
  {
    homeId: text("home_id").notNull(),
    setId: text("set_id").notNull(),
    sha256: text("sha256").notNull(),
    json: text("json").notNull(),
  },
  (table) => [primaryKey({ columns: [table.homeId, table.setId, table.sha256] })],
);
