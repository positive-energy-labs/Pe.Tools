import { blob, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { Sha256 } from "../ports.ts";

/** The manifest addresses each independently verified and repairable payload by digest. */
export const geometryChunk = sqliteTable("geometry_chunk", {
  sha: text("sha").$type<Sha256>().primaryKey(),
  bytes: blob("bytes", { mode: "buffer" }).$type<Uint8Array>().notNull(),
});

/**
 * A digest with claims has no committed owner yet. Concurrent publishers can share those bytes.
 * The first commit removes all its claims. Observations are immutable and never pruned with points.
 */
export const pendingGeometry = sqliteTable(
  "pending_geometry",
  {
    sha: text("sha")
      .$type<Sha256>()
      .notNull()
      .references(() => geometryChunk.sha, { onDelete: "cascade" }),
    writer: text("writer").notNull(),
  },
  (t) => [primaryKey({ columns: [t.sha, t.writer] })],
);
