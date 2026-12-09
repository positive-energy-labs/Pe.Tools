import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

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
    index("idx_reading_kind_slot").on(table.kind, table.pointerSlot),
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

export const blob = sqliteTable("blob", {
  sha256: text("sha256").primaryKey(),
  kind: text("kind").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  createdMs: integer("created_ms").notNull(),
  lastSeenMs: integer("last_seen_ms").notNull(),
});

export const cacheDbSchema = { reading, readingElement, blob };
