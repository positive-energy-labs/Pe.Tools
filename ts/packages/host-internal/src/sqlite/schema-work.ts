import { sql } from "drizzle-orm";
import { check, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { historySubject as subject } from "../../../host-core/src/history/schema.ts";

/** One Work document (or authored home file) by `(kind, scope_key)`; `revision` fences writers. */
export { subject };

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
