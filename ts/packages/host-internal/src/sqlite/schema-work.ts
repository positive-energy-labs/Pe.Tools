import { sql } from "drizzle-orm";
import { check, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/** One Work document (or authored home file) by `(kind, scope_key)`; `revision` fences writers. */
export const subject = sqliteTable(
  "subject",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    kind: text("kind").notNull(),
    scopeKey: text("scope_key").notNull(),
    revision: integer("revision").notNull(),
    history: integer("history").notNull(),
    sink: text("sink", { enum: ["work", "home-file"] }).notNull(),
    docJson: text("doc_json").notNull(),
    updatedMs: integer("updated_ms").notNull(),
  },
  (t) => [
    uniqueIndex("subject_kind_scope").on(t.kind, t.scopeKey),
    check("subject_kind", sql`length(${t.kind}) > 0`),
    check("subject_scope", sql`length(${t.scopeKey}) > 0`),
    check("subject_revision", sql`${t.revision} >= 0`),
    check("subject_history", sql`${t.history} IN (0, 1)`),
    check("subject_sink", sql`${t.sink} IN ('work', 'home-file')`),
    check("subject_json", sql`json_valid(${t.docJson})`),
  ],
);

/** The retained undo suffix of one subject, oldest first (`ord`). */
export const workEdit = sqliteTable(
  "work_edit",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    subjectId: integer("subject_id")
      .notNull()
      .references(() => subject.id, { onDelete: "cascade" }),
    ord: integer("ord").notNull(),
    revision: integer("revision").notNull(),
    base: integer("base").notNull(),
    by: text("by"),
    recordJson: text("record_json").notNull(),
  },
  (t) => [
    uniqueIndex("work_edit_subject_ord").on(t.subjectId, t.ord),
    check("work_edit_ord", sql`${t.ord} >= 0`),
    check("work_edit_json", sql`json_valid(${t.recordJson})`),
  ],
);
