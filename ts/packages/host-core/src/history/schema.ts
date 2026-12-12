import { sql } from "drizzle-orm";
import {
  check,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

/**
 * Canonical portable Drizzle definitions for `pe.db` `kv` and `subject` tables
 * (re-exported by `@pe/host-internal/sqlite` so there is one table definition across the repo).
 */
export const historyKv = sqliteTable(
  "kv",
  {
    ns: text("ns").notNull(),
    key: text("key").notNull(),
    value: text("value").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.ns, t.key] }),
    uniqueIndex("kv_opaque_value")
      .on(t.value)
      .where(sql`${t.ns} = 'opaque'`),
  ],
);

export const historySubject = sqliteTable(
  "subject",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    kind: text("kind").notNull(),
    scopeKey: text("scope_key").notNull(),
    revision: integer("revision").notNull(),
    /** The route schema stamp the bare `doc_json` was written under; another stamp reads as absent. */
    schemaVersion: integer("schema_version").notNull(),
    sink: text("sink", { enum: ["work", "home-file"] }).notNull(),
    docJson: text("doc_json").notNull(),
    updatedMs: integer("updated_ms").notNull(),
  },
  (t) => [
    uniqueIndex("subject_kind_scope").on(t.kind, t.scopeKey),
    check("subject_kind", sql`length(${t.kind}) > 0`),
    check("subject_scope", sql`length(${t.scopeKey}) > 0`),
    check("subject_revision", sql`${t.revision} >= 0`),
    check("subject_schema_version", sql`${t.schemaVersion} >= 1`),
    check("subject_sink", sql`${t.sink} IN ('work', 'home-file')`),
    check("subject_json", sql`json_valid(${t.docJson})`),
  ],
);
