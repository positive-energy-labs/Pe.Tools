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

/** Authoritative tables and constraints for the host’s durable SQLite database. */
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

/** One Work document (or authored home file) by `(kind, scope_key)`; `revision` fences writers. */
export const subject = sqliteTable(
  "subject",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    kind: text("kind").notNull(),
    scopeKey: text("scope_key").notNull(),
    revision: integer("revision").notNull(),
    history: integer("history").notNull(),
    sink: text("sink", { enum: ["work", "home-file"] }).notNull(),
    docJson: text("doc_json").notNull(),
    updatedMs: integer("updated_ms").notNull(),
  },
  (t) => [
    uniqueIndex("subject_kind_scope").on(t.kind, t.scopeKey),
    check("subject_kind", sql`length(${t.kind}) > 0`),
    check("subject_scope", sql`length(${t.scopeKey}) > 0`),
    check("subject_revision", sql`${t.revision} >= 0`),
    check("subject_history", sql`${t.history} IN (0, 1)`),
    check("subject_sink", sql`${t.sink} IN ('work', 'home-file')`),
    check("subject_json", sql`json_valid(${t.docJson})`),
  ],
);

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

/** One admitted action: caller-minted `id`, its intent hash, and the receipt it settles into. */
export const command = sqliteTable(
  "command",
  {
    id: text("id").primaryKey(),
    receiptId: text("receipt_id").notNull().unique(),
    revision: integer("revision").notNull(),
    key: text("key").notNull(),
    intentSha: text("intent_sha").notNull(),
    runRef: text("run_ref"),
    state: text("state", {
      enum: ["running", "succeeded", "failed", "unknown", "incomplete", "cancelled", "refused"],
    }).notNull(),
    dispatchedMs: integer("dispatched_ms"),
    receiptJson: text("receipt_json").notNull(),
    firstSeq: integer("first_seq").notNull(),
    createdMs: integer("created_ms").notNull(),
    updatedMs: integer("updated_ms").notNull(),
  },
  (t) => [
    index("command_state").on(t.state),
    check("command_id", sql`length(${t.id}) > 0`),
    check("command_revision", sql`${t.revision} >= 1`),
    check("command_intent_sha", sql`length(${t.intentSha}) = 64`),
    check(
      "command_state",
      sql`${t.state} IN ('running', 'succeeded', 'failed', 'unknown', 'incomplete', 'cancelled', 'refused')`,
    ),
    check("command_receipt_json", sql`json_valid(${t.receiptJson})`),
    check("command_refusal", sql`${t.state} <> 'refused' OR ${t.dispatchedMs} IS NULL`),
  ],
);

export const opAttemptStates = [
  "pending",
  "dispatched",
  "open",
  "succeeded",
  "failed",
  "cancelled",
  "refused",
  "unknown",
] as const;
export type OpAttemptState = (typeof opAttemptStates)[number];

/** One step of a command. Native rows are SDK op attempts: their outcome is evidence-bound. */
export const opAttempt = sqliteTable(
  "op_attempt",
  {
    commandId: text("command_id")
      .notNull()
      .references(() => command.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    ord: integer("ord").notNull(),
    kind: text("kind", { enum: ["native", "file", "publication"] }).notNull(),
    opKey: text("op_key").notNull(),
    incarnation: text("incarnation").notNull(),
    openFence: text("open_fence"),
    state: text("state", { enum: opAttemptStates }).notNull(),
    dispatchedMs: integer("dispatched_ms"),
    evidenceSha: text("evidence_sha"),
  },
  (t) => [
    primaryKey({ columns: [t.commandId, t.id] }),
    index("op_attempt_state").on(t.state),
    check("op_attempt_ord", sql`${t.ord} >= 0`),
    check("op_attempt_kind", sql`${t.kind} IN ('native', 'file', 'publication')`),
    check("op_attempt_fence", sql`${t.openFence} IS NULL OR json_valid(${t.openFence})`),
    check(
      "op_attempt_state",
      sql`${t.state} IN ('pending', 'dispatched', 'open', 'succeeded', 'failed', 'cancelled', 'refused', 'unknown')`,
    ),
    check("op_attempt_refusal", sql`${t.state} <> 'refused' OR ${t.dispatchedMs} IS NULL`),
    check(
      "op_attempt_dispatch",
      sql`${t.state} NOT IN ('dispatched', 'open') OR ${t.dispatchedMs} IS NOT NULL`,
    ),
    check("op_attempt_sha", sql`${t.evidenceSha} IS NULL OR length(${t.evidenceSha}) = 64`),
    check(
      "op_attempt_native_evidence",
      sql`${t.kind} <> 'native' OR ${t.state} NOT IN ('succeeded', 'failed') OR ${t.evidenceSha} IS NOT NULL`,
    ),
  ],
);

/** One native Save As event; `settled_ms` is null until the shell install acknowledged it. */
export const documentLineage = sqliteTable("document_lineage", {
  lineageId: text("lineage_id").primaryKey(),
  landedMs: integer("landed_ms").notNull(),
  settledMs: integer("settled_ms"),
});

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

export const peDbSchema = {
  hostFact,
  subject,
  workEdit,
  command,
  opAttempt,
  documentLineage,
  homeWrite,
  kv,
} as const;
