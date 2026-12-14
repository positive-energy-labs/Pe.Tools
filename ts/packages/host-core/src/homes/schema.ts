// Owned by `@pe/host-core/homes` (ADR 0072 seam 5); `@pe/host-internal` generates the desktop DDL from it.
import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** A lowercase 64-hex SHA-256, or NULL where the column allows it. */
const sha = (column: unknown) =>
  sql`${column} IS NULL OR (length(${column}) = 64 AND ${column} NOT GLOB '*[^0-9a-f]*')`;

/**
 * One home-file write (Settings, Pods) by logical address (ADR 0072 seam 5). `seq` is the identity
 * undo and the Timeline key on, never a content hash. A write lands blob, then this row (`pending`),
 * then the file, then `applied`; a failed file step deletes its row. An undo is its own later write
 * that names the write it restores (`undo_of_seq`) and marks it (`undone_by_seq`).
 *
 * Gate 4: no OS path is storable. `home_id` is an adapter-minted opaque id; `rel_path` is POSIX,
 * relative, with no drive, no backslash, no empty, `.` or `..` segment, and no NUL.
 */
export const homeWrite = sqliteTable(
  "home_write",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    tier: text("tier").notNull(),
    homeId: text("home_id").notNull(),
    /** The accepted project identity used by file Work, independent of the storage address. */
    publicHomeId: text("public_home_id"),
    relPath: text("rel_path").notNull(),
    /** Null: this write removed the file. */
    sha256: text("sha256"),
    /** Null: the file was absent before this write. */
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
