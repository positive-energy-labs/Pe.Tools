import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** One native Save As event; `settled_ms` is null until the shell install acknowledged it. */
export const documentLineage = sqliteTable("document_lineage", {
  lineageId: text("lineage_id").primaryKey(),
  landedMs: integer("landed_ms").notNull(),
  settledMs: integer("settled_ms"),
});
