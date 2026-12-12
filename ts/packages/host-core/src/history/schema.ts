import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Portable Drizzle definitions for `pe.db` tables read/written by `CheckpointHistory`.
 * Matches `ts/packages/host-internal/src/sqlite/{schema-meta,schema-work}.ts` without importing
 * Node or `@pe/host-internal`.
 */
export const historyKv = sqliteTable(
  "kv",
  {
    ns: text("ns").notNull(),
    key: text("key").notNull(),
    value: text("value").notNull(),
  },
  (t) => [primaryKey({ columns: [t.ns, t.key] })],
);

export const historySubject = sqliteTable("subject", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind").notNull(),
  scopeKey: text("scope_key").notNull(),
  revision: integer("revision").notNull(),
  history: integer("history").notNull(),
  sink: text("sink", { enum: ["work", "home-file"] }).notNull(),
  docJson: text("doc_json").notNull(),
  updatedMs: integer("updated_ms").notNull(),
});
