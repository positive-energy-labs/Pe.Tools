import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** One authored home-file save (Settings, Pods): undo restores its prior bytes and marks it undone. */
export const homeWrite = sqliteTable(
  "home_write",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    path: text("path").notNull(),
    home: text("home").notNull(),
    owner: text("owner").notNull(),
    sha256: text("sha256").notNull(),
    priorSha256: text("prior_sha256"),
    rowJson: text("row_json").notNull(),
    undoneAt: text("undone_at"),
    undoneByJson: text("undone_by_json"),
  },
  (t) => [
    index("home_write_path").on(t.path, t.sha256),
    check("home_write_json", sql`json_valid(${t.rowJson})`),
    check(
      "home_write_undone_by_json",
      sql`${t.undoneByJson} IS NULL OR json_valid(${t.undoneByJson})`,
    ),
    check("home_write_undo", sql`(${t.undoneAt} IS NULL) = (${t.undoneByJson} IS NULL)`),
  ],
);
