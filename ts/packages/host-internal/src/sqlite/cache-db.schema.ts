import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import {
  cacheBlob as blob,
  cacheDecision as decision,
  cacheKv as kv,
  cacheReading as reading,
} from "../../../host-core/src/cache/schema.ts";

export { blob, decision, kv, reading };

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

export const cacheDbSchema = { reading, readingElement, blob, kv, decision };
