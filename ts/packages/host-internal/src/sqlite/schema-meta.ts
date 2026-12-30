import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { historyKv as kv } from "../../../host-core/src/history/schema.ts";

export { kv };

export const place = sqliteTable(
  "place",
  {
    id: text("id").primaryKey(),
    ord: integer("ord").notNull(),
    documentKey: text("document_key"),
    payloadJson: text("payload_json").notNull(),
  },
  (t) => [index("place_ord").on(t.ord), check("place_json", sql`json_valid(${t.payloadJson})`)],
);

export const pointer = sqliteTable(
  "pointer",
  {
    id: text("id").primaryKey(),
    threadId: text("thread_id").notNull(),
    ord: integer("ord").notNull(),
    payloadJson: text("payload_json").notNull(),
  },
  (t) => [
    index("pointer_thread").on(t.threadId, t.ord),
    check("pointer_json", sql`json_valid(${t.payloadJson})`),
  ],
);

export const notice = sqliteTable(
  "notice",
  { id: text("id").primaryKey(), revision: integer("revision").notNull() },
  (t) => [check("notice_revision", sql`${t.revision} >= 0`)],
);

export const activity = sqliteTable(
  "activity",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    source: text("source").notNull(),
    entryKey: text("entry_key").notNull(),
    documentKey: text("document_key"),
    atMs: integer("at_ms").notNull(),
    throughMs: integer("through_ms"),
    payloadJson: text("payload_json").notNull(),
  },
  (t) => [
    uniqueIndex("activity_source_key").on(t.source, t.entryKey),
    index("activity_source_at").on(t.source, t.atMs, t.throughMs),
    index("activity_doc_at").on(t.source, t.documentKey, t.atMs),
    check("activity_json", sql`json_valid(${t.payloadJson})`),
  ],
);

export const machine = sqliteTable(
  "machine",
  {
    kind: text("kind").notNull(),
    key: text("key").notNull(),
    valueJson: text("value_json").notNull(),
    updatedMs: integer("updated_ms").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.kind, t.key] }),
    check("machine_json", sql`json_valid(${t.valueJson})`),
  ],
);
