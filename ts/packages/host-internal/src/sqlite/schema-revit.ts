import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const documentLineage = sqliteTable("document_lineage", {
  lineageId: text("lineage_id").primaryKey(),
  landedMs: integer("landed_ms").notNull(),
  settledMs: integer("settled_ms"),
});
