import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

/**
 * `pe.db`: the host's one local authority (ADR 0067 Contract 1). The DDL that creates these tables
 * lives hand-reviewed in `pe-db.migrations.ts`; these Drizzle tables are its typed read/write view
 * and must name the same columns. `CHECK`s and triggers live only in the SQL.
 */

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
  (t) => [index("host_fact_kind_seq").on(t.kind, t.seq)],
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
  (t) => [uniqueIndex("subject_kind_scope").on(t.kind, t.scopeKey)],
);

/** The retained undo suffix of one subject, oldest first (`ord`). */
export const workEdit = sqliteTable(
  "work_edit",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    subjectId: integer("subject_id").notNull(),
    ord: integer("ord").notNull(),
    revision: integer("revision").notNull(),
    base: integer("base").notNull(),
    by: text("by"),
    recordJson: text("record_json").notNull(),
  },
  (t) => [uniqueIndex("work_edit_subject_ord").on(t.subjectId, t.ord)],
);

/** Every patch path one retained edit touched, so overlap queries never parse `record_json`. */
export const workEditPath = sqliteTable(
  "work_edit_path",
  {
    editId: integer("edit_id").notNull(),
    pathJson: text("path_json").notNull(),
  },
  (t) => [primaryKey({ columns: [t.editId, t.pathJson] })],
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
  (t) => [index("command_state").on(t.state)],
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
    commandId: text("command_id").notNull(),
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
  (t) => [primaryKey({ columns: [t.commandId, t.id] })],
);

export const commandClaim = sqliteTable(
  "command_claim",
  {
    commandId: text("command_id").notNull(),
    ord: integer("ord").notNull(),
    kind: text("kind").notNull(),
    claimJson: text("claim_json").notNull(),
  },
  (t) => [primaryKey({ columns: [t.commandId, t.ord] })],
);

export const commandConsumes = sqliteTable(
  "command_consumes",
  {
    commandId: text("command_id").notNull(),
    ord: integer("ord").notNull(),
    kind: text("kind").notNull(),
    consumedJson: text("consumed_json").notNull(),
  },
  (t) => [primaryKey({ columns: [t.commandId, t.ord] })],
);

/** One native Save As event; `settled_ms` is null until the shell install acknowledged it. */
export const documentLineage = sqliteTable("document_lineage", {
  lineageId: text("lineage_id").primaryKey(),
  landedMs: integer("landed_ms").notNull(),
  settledMs: integer("settled_ms"),
});

/** Where one document key was last seen open (path/title); rekeyed with its Work on Save As. */
export const place = sqliteTable("place", {
  documentKey: text("document_key").primaryKey(),
  title: text("title"),
  path: text("path"),
  lifetime: text("lifetime"),
  updatedMs: integer("updated_ms").notNull(),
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
  (t) => [index("home_write_path").on(t.path, t.sha256)],
);

/** Small namespaced scalars: the db epoch, opaque-id mappings, discard records. */
export const kv = sqliteTable(
  "kv",
  {
    ns: text("ns").notNull(),
    key: text("key").notNull(),
    value: text("value").notNull(),
  },
  (t) => [primaryKey({ columns: [t.ns, t.key] })],
);

export const peDbSchema = {
  hostFact,
  subject,
  workEdit,
  workEditPath,
  command,
  opAttempt,
  commandClaim,
  commandConsumes,
  documentLineage,
  place,
  homeWrite,
  kv,
} as const;
