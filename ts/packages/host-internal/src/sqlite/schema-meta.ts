import { sql } from "drizzle-orm";
import { primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/** Small namespaced scalars: the db epoch, opaque-id mappings, discard records. */
export const kv = sqliteTable(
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
