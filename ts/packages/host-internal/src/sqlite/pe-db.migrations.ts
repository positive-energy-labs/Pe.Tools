import { persistedReceiptSchema, projectReceipt } from "@pe/agent-contracts";
import { and, eq, gt, isNotNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-sqlite";
import { nativeEvidenceSha } from "./native-evidence.ts";
import type { SqliteMigration } from "./migrate.ts";
import { command, kv, opAttempt, peDbSchema } from "./pe-db.schema.ts";
import { schemaDdl } from "./schema-ddl.ts";

export const PE_DB_TRIGGERS = [
  "op_attempt_dispatch_sticky",
  "op_attempt_outcome_immutable",
  "command_dispatch_sticky",
] as const;

const outcomeTrigger = `
-- A native outcome settled with evidence is final: no later write changes its state or evidence.
CREATE TRIGGER op_attempt_outcome_immutable
BEFORE UPDATE ON op_attempt
WHEN OLD.kind = 'native'
  AND OLD.state IN ('succeeded', 'failed')
  AND OLD.evidence_sha IS NOT NULL
  AND (NEW.state IS NOT OLD.state OR NEW.evidence_sha IS NOT OLD.evidence_sha)
BEGIN
  SELECT RAISE(ABORT, 'op_attempt_outcome_immutable: a settled native outcome is final');
END;
`;

const triggers = `
-- Once dispatched, an attempt stays dispatched: its dispatch time never clears or moves.
CREATE TRIGGER op_attempt_dispatch_sticky
BEFORE UPDATE OF dispatched_ms ON op_attempt
WHEN OLD.dispatched_ms IS NOT NULL AND NEW.dispatched_ms IS NOT OLD.dispatched_ms
BEGIN
  SELECT RAISE(ABORT, 'op_attempt_dispatch_sticky: a dispatched attempt keeps its dispatch time');
END;

${outcomeTrigger}
CREATE TRIGGER command_dispatch_sticky
BEFORE UPDATE OF dispatched_ms ON command
WHEN OLD.dispatched_ms IS NOT NULL AND NEW.dispatched_ms IS NULL
BEGIN
  SELECT RAISE(ABORT, 'command_dispatch_sticky: a dispatched command stays dispatched');
END;
`;

export const PE_DB_MIGRATIONS: readonly SqliteMigration[] = [
  { id: "0001_pe_db", sql: schemaDdl(peDbSchema, { strict: true, withoutRowId: [kv] }) + triggers },
  {
    id: "0002_prune_shadow_tables",
    sql: ["command_claim", "command_consumes", "work_edit_path", "place"]
      .map((table) => `DROP TABLE IF EXISTS ${table};`)
      .join("\n"),
  },
  {
    id: "0003_native_evidence",
    sql: "DROP TRIGGER op_attempt_outcome_immutable;",
    upgrade(raw) {
      // Retain original receipt bytes for audit. Repair the derived attempt rows in the same
      // migration transaction, then restore the immutable outcome trigger before committing.
      const db = drizzle({ client: raw });
      let after = "";
      for (;;) {
        const batch = db
          .select({ id: command.id, json: command.receiptJson, state: command.state })
          .from(command)
          .where(gt(command.id, after))
          .orderBy(command.id)
          .limit(256)
          .all();
        if (!batch.length) break;
        for (const row of batch) {
          const stored = persistedReceiptSchema.safeParse(JSON.parse(row.json));
          const steps =
            stored.success && stored.data.body.kind === "action"
              ? new Map(stored.data.body.value.steps.map((step) => [step.id, step]))
              : new Map<string, import("@pe/agent-contracts").ActionStep>();
          const attempts = db
            .select()
            .from(opAttempt)
            .where(and(eq(opAttempt.commandId, row.id), isNotNull(opAttempt.evidenceSha)))
            .all();
          for (const attempt of attempts) {
            const step = steps.get(attempt.id);
            const evidenceSha = step ? nativeEvidenceSha(step) : null;
            const state =
              attempt.kind === "native" &&
              evidenceSha === null &&
              (attempt.state === "failed" || attempt.state === "succeeded")
                ? attempt.dispatchedMs === null
                  ? "unknown"
                  : "open"
                : attempt.state;
            db.update(opAttempt)
              .set({ state, evidenceSha })
              .where(and(eq(opAttempt.commandId, row.id), eq(opAttempt.id, attempt.id)))
              .run();
          }
          if (stored.success && stored.data.body.kind === "action") {
            const projected = projectReceipt(stored.data);
            if (
              projected.body.kind === "action" &&
              projected.body.value.state === "unknown" &&
              stored.data.body.value.state !== "unknown"
            )
              db.update(command).set({ state: "unknown" }).where(eq(command.id, row.id)).run();
          }
        }
        after = batch.at(-1)!.id;
      }
      raw.exec(outcomeTrigger);
    },
  },
];
