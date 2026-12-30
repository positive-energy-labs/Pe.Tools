import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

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

export const opAttempt = sqliteTable(
  "op_attempt",
  {
    commandId: text("command_id")
      .notNull()
      .references(() => command.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    ord: integer("ord").notNull(),
    kind: text("kind", { enum: ["native"] }).notNull(),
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

export const run = sqliteTable(
  "run",
  {
    id: text("id").primaryKey(),
    createdMs: integer("created_ms").notNull(),
    status: text("status").notNull(),
    receiptJson: text("receipt_json").notNull(),
  },
  (t) => [
    index("run_created").on(t.createdMs),
    check("run_receipt", sql`json_valid(${t.receiptJson})`),
  ],
);

export const runStep = sqliteTable(
  "run_step",
  {
    requestId: text("request_id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => run.id, { onDelete: "cascade" }),
    method: text("method").notNull(),
    state: text("state").notNull(),
    dispatchedMs: integer("dispatched_ms").notNull(),
  },
  (t) => [index("run_step_parent").on(t.runId)],
);
