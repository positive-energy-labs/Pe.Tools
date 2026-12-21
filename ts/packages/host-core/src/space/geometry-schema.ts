import { blob, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { Sha256 } from "../ports.ts";

export const geometryChunk = sqliteTable("geometry_chunk", {
  sha: text("sha").$type<Sha256>().primaryKey(),
  bytes: blob("bytes", { mode: "buffer" }).$type<Uint8Array>().notNull(),
});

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
