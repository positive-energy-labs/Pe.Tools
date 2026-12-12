import { sql } from "drizzle-orm";
import { check, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { historySubject as subject } from "../../../host-core/src/history/schema.ts";

/** One Work document (or authored home file) by `(kind, scope_key)`; `revision` fences writers. */
export { subject };

/** The retained edits of one subject, oldest first (`ord`); `by` is the author for own-step undo. */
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
    // The one `WorkEdit` shape (`workEditRecordSchema`): leaf changes and an integer time. `IS`, not
    // `=`: an absent key types as NULL, and a CHECK that evaluates NULL passes.
    check(
      "work_edit_shape",
      sql`json_type(${t.recordJson}, '$.changes') IS 'array' AND json_type(${t.recordJson}, '$.at') IS 'integer'`,
    ),
  ],
);
