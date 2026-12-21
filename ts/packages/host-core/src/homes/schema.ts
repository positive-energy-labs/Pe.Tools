import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

const sha = (column: unknown) =>
  sql`${column} IS NULL OR (length(${column}) = 64 AND ${column} NOT GLOB '*[^0-9a-f]*')`;

export const homeWrite = sqliteTable(
  "home_write",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    tier: text("tier").notNull(),
    homeId: text("home_id").notNull(),
    publicHomeId: text("public_home_id"),
    relPath: text("rel_path").notNull(),
    sha256: text("sha256"),
    priorSha256: text("prior_sha256"),
    atMs: integer("at_ms").notNull(),
    byJson: text("by_json").notNull(),
    state: text("state").notNull(),
    undoOfSeq: integer("undo_of_seq"),
    undoneBySeq: integer("undone_by_seq"),
  },
  (t) => [
    index("home_write_address").on(t.tier, t.homeId, t.relPath, t.seq),
    check("home_write_tier", sql`${t.tier} IN ('user', 'project', 'firm')`),
    check("home_write_state", sql`${t.state} IN ('pending', 'applied')`),
    check(
      "home_write_home_id",
      sql`length(${t.homeId}) > 0 AND instr(${t.homeId}, '\\') = 0 AND instr(${t.homeId}, '/') = 0 AND instr(${t.homeId}, ':') = 0 AND instr(${t.homeId}, char(0)) = 0`,
    ),
    check(
      "home_write_rel_path",
      sql`length(${t.relPath}) > 0
        AND instr(${t.relPath}, '\\') = 0
        AND instr(${t.relPath}, char(0)) = 0
        AND substr(${t.relPath}, 1, 1) <> '/'
        AND substr(${t.relPath}, -1, 1) <> '/'
        AND substr(${t.relPath}, 2, 1) <> ':'
        AND instr(${t.relPath}, '//') = 0
        AND '/' || ${t.relPath} || '/' NOT LIKE '%/../%'
        AND '/' || ${t.relPath} || '/' NOT LIKE '%/./%'`,
    ),
    check(
      "home_write_public_id",
      sql`(${t.tier} = 'project') = (${t.publicHomeId} IS NOT NULL) AND (${sha(t.publicHomeId)}) AND coalesce(instr(${t.publicHomeId},char(0)),0) = 0`,
    ),
    check("home_write_sha256", sha(t.sha256)),
    check("home_write_prior_sha256", sha(t.priorSha256)),
    check("home_write_by_json", sql`json_valid(${t.byJson})`),
    check("home_write_undo_of", sql`${t.undoOfSeq} IS NULL OR ${t.undoOfSeq} < ${t.seq}`),
    check("home_write_undone_by", sql`${t.undoneBySeq} IS NULL OR ${t.undoneBySeq} > ${t.seq}`),
  ],
);
