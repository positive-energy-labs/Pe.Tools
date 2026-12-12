import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** Global publication order: `/feed?after=<seq>` and every host-log reader resume from `seq`. */
export const hostFact = sqliteTable(
  "host_fact",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    kind: text("kind").notNull(),
    runRef: text("run_ref"),
    subjectId: integer("subject_id"),
    payloadJson: text("payload_json").notNull(),
    createdMs: integer("created_ms").notNull(),
  },
  (t) => [
    index("host_fact_kind_seq").on(t.kind, t.seq),
    check("host_fact_kind", sql`length(${t.kind}) > 0`),
    check("host_fact_json", sql`json_valid(${t.payloadJson})`),
  ],
);
