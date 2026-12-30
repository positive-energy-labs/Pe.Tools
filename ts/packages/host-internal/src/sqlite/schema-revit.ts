import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

const base = {
  lineageId: text("lineage_id").primaryKey(),
  landedMs: integer("landed_ms").notNull(),
  settledMs: integer("settled_ms"),
};

export const documentLineageV1 = sqliteTable("document_lineage", base);
export const documentLineage = sqliteTable("document_lineage", {
  ...base,
  kind: text("kind"),
  documentKey: text("document_key"),
  payloadJson: text("payload_json"),
});
