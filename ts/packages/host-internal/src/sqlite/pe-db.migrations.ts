import { createHash } from "node:crypto";
import { canonicalRouteInput, persistedReceiptSchema, type ActionStep } from "@pe/agent-contracts";
import { and, eq, gt, isNotNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-sqlite";
import type { SqliteMigration } from "./migrate.ts";
import { command, kv, opAttempt, peDbSchema } from "./pe-db.schema.ts";
import { schemaDdl } from "./schema-ddl.ts";

export const PE_DB_TRIGGERS = [
  "op_attempt_dispatch_sticky",
  "op_attempt_outcome_immutable",
  "op_attempt_native_cancelled_evidence_insert",
  "op_attempt_native_cancelled_evidence_update",
  "command_dispatch_sticky",
] as const;

const outcomeTrigger0001 = `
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

const initialTriggers = `
-- Once dispatched, an attempt stays dispatched: its dispatch time never clears or moves.
CREATE TRIGGER op_attempt_dispatch_sticky
BEFORE UPDATE OF dispatched_ms ON op_attempt
WHEN OLD.dispatched_ms IS NOT NULL AND NEW.dispatched_ms IS NOT OLD.dispatched_ms
BEGIN
  SELECT RAISE(ABORT, 'op_attempt_dispatch_sticky: a dispatched attempt keeps its dispatch time');
END;

${outcomeTrigger0001}
CREATE TRIGGER command_dispatch_sticky
BEFORE UPDATE OF dispatched_ms ON command
WHEN OLD.dispatched_ms IS NOT NULL AND NEW.dispatched_ms IS NULL
BEGIN
  SELECT RAISE(ABORT, 'command_dispatch_sticky: a dispatched command stays dispatched');
END;
`;

// Migration-only verbatim 213baffd1 evidence helper used strictly inside historical 0003_native_evidence.
// Never exported and never called by live code (P29-CONTRACT.md A1/A5/D).
const LEGACY_0003_SDK_STATES = new Set(["ok", "failed", "cancelled", "refused", "abandoned"]);

function legacy0003StepEvidence(step: Record<string, unknown>): unknown {
  if (step.kind !== "native") return null;
  if (step.transport === "bridge") {
    if (step.bridgeReply === "unsettled") return null;
    const rawTouched = step.touched as { kind?: unknown } | undefined;
    const touched =
      step.bridgeReply === "touched" || rawTouched?.kind !== "unknown" ? rawTouched : undefined;
    return touched || step.nativeEvidence ? { touched, observed: step.nativeEvidence } : null;
  }
  const opReceipt = step.opReceipt as { requestId?: unknown; key?: unknown } | undefined;
  if (opReceipt && opReceipt.requestId === step.id && opReceipt.key === step.key) return opReceipt;
  const sdkEnvelope = step.sdkEnvelope as { requestId?: unknown; state?: unknown } | undefined;
  if (step.transport === "sdk" && sdkEnvelope && typeof sdkEnvelope.state === "string") {
    const input = step.input as { argv?: unknown } | null | undefined;
    const argv = Array.isArray(input?.argv) ? input.argv : null;
    const allowsNull =
      argv !== null &&
      !argv.includes("--request-id") &&
      (argv[0] === "bootstrap" || (argv[0] === "session" && argv[1] === "list"));
    const idMatches =
      sdkEnvelope.requestId !== null ? sdkEnvelope.requestId === step.id : allowsNull;
    if (
      idMatches &&
      LEGACY_0003_SDK_STATES.has(sdkEnvelope.state) &&
      step.state !== "unknown" &&
      (step.state !== "succeeded" || sdkEnvelope.state === "ok") &&
      (step.state !== "cancelled" || sdkEnvelope.state === "cancelled")
    )
      return sdkEnvelope;
  }
  return null;
}

// legacy receipt-JSON digest for pre-native-evidence rows; append-only keeps this body; never treated as VerifiedNativeEvidence or re-judged (P29-CONTRACT)
function legacy0003EvidenceSha(step: Record<string, unknown>): string | null {
  const evidence = legacy0003StepEvidence(step);
  return evidence === null
    ? null
    : createHash("sha256").update(canonicalRouteInput(evidence)).digest("hex");
}

// Append-only forward enforcement for dispatched native cancelled outcomes and immutable
// cancelled rows with evidence. Allows sibling upserts on legacy cancelled rows with NULL
// evidence_sha without mutating or downgrading any historical row.
const nativeEvidenceTriggers0004 = `
DROP TRIGGER IF EXISTS op_attempt_native_cancelled_evidence_insert;
CREATE TRIGGER op_attempt_native_cancelled_evidence_insert
BEFORE INSERT ON op_attempt
WHEN NEW.kind = 'native'
  AND NEW.state = 'cancelled'
  AND NEW.dispatched_ms IS NOT NULL
  AND NEW.evidence_sha IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM op_attempt
    WHERE command_id = NEW.command_id
      AND id = NEW.id
      AND state = 'cancelled'
      AND evidence_sha IS NULL
  )
BEGIN
  SELECT RAISE(ABORT, 'op_attempt_native_cancelled_evidence: a dispatched cancelled native outcome requires evidence');
END;

DROP TRIGGER IF EXISTS op_attempt_native_cancelled_evidence_update;
CREATE TRIGGER op_attempt_native_cancelled_evidence_update
BEFORE UPDATE ON op_attempt
WHEN NEW.kind = 'native'
  AND NEW.state = 'cancelled'
  AND NEW.dispatched_ms IS NOT NULL
  AND NEW.evidence_sha IS NULL
  AND NOT (OLD.state = 'cancelled' AND OLD.evidence_sha IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'op_attempt_native_cancelled_evidence: a dispatched cancelled native outcome requires evidence');
END;

DROP TRIGGER IF EXISTS op_attempt_outcome_immutable;
CREATE TRIGGER op_attempt_outcome_immutable
BEFORE UPDATE ON op_attempt
WHEN OLD.kind = 'native'
  AND OLD.state IN ('succeeded', 'failed', 'cancelled')
  AND OLD.evidence_sha IS NOT NULL
  AND (NEW.state IS NOT OLD.state OR NEW.evidence_sha IS NOT OLD.evidence_sha)
BEGIN
  SELECT RAISE(ABORT, 'op_attempt_outcome_immutable: a settled native outcome is final');
END;
`;

function expectedAttemptState(step: ActionStep): string {
  switch (step.state) {
    case "running":
      return step.dispatchedAt ? "dispatched" : "pending";
    case "failed":
    case "cancelled":
      return step.notDispatched && !step.dispatchedAt ? "refused" : step.state;
    case "unknown":
      return step.dispatchedAt ? "open" : "unknown";
    case "succeeded":
      return "succeeded";
  }
}

export const PE_DB_MIGRATIONS: readonly SqliteMigration[] = [
  {
    id: "0001_pe_db",
    sql: schemaDdl(peDbSchema, { strict: true, withoutRowId: [kv] }) + initialTriggers,
  },
  {
    id: "0002_prune_shadow_tables",
    sql: ["command_claim", "command_consumes", "work_edit_path", "place"]
      .map((table) => `DROP TABLE IF EXISTS ${table};`)
      .join("\n"),
  },
  {
    // Verbatim 213baffd1 body (shipped on rc1 candidate branch; preserved append-only).
    id: "0003_native_evidence",
    sql: "DROP TRIGGER IF EXISTS op_attempt_outcome_immutable;",
    upgrade(raw) {
      // Retain original receipt bytes and every existing terminal outcome. Refresh evidence_sha
      // only where stricter transport evidence is present, or clear non-terminal placeholder
      // hashes; a migration may never downgrade an existing terminal row. Restore the immutable
      // outcome trigger before committing.
      const db = drizzle({ client: raw });
      let after = "";
      for (;;) {
        const batch = db
          .select({ id: command.id, json: command.receiptJson })
          .from(command)
          .where(gt(command.id, after))
          .orderBy(command.id)
          .limit(256)
          .all();
        if (!batch.length) break;
        for (const row of batch) {
          const parsed = JSON.parse(row.json) as {
            body?: { kind?: unknown; value?: { steps?: readonly Record<string, unknown>[] } };
          };
          const steps =
            parsed.body?.kind === "action" && Array.isArray(parsed.body.value?.steps)
              ? new Map(
                  parsed.body.value.steps
                    .filter(
                      (step): step is Record<string, unknown> & { id: string } =>
                        typeof step.id === "string",
                    )
                    .map((step) => [step.id, step]),
                )
              : new Map<string, Record<string, unknown>>();
          const attempts = db
            .select()
            .from(opAttempt)
            .where(and(eq(opAttempt.commandId, row.id), isNotNull(opAttempt.evidenceSha)))
            .all();
          for (const attempt of attempts) {
            const step = steps.get(attempt.id);
            const evidenceSha = step ? legacy0003EvidenceSha(step) : null;
            const terminalNative =
              attempt.kind === "native" &&
              (attempt.state === "succeeded" ||
                attempt.state === "failed" ||
                attempt.state === "cancelled");
            // Never downgrade a historical terminal row (e.g. pre-0003 SDK steps whose receipts
            // predate sdkEnvelope): keep its terminal state and existing 64-hex evidence_sha.
            if (terminalNative && evidenceSha === null) continue;
            if (evidenceSha === attempt.evidenceSha) continue;
            db.update(opAttempt)
              .set({ evidenceSha })
              .where(and(eq(opAttempt.commandId, row.id), eq(opAttempt.id, attempt.id)))
              .run();
          }
        }
        after = batch.at(-1)!.id;
      }
      raw.exec(outcomeTrigger0001);
    },
  },
  {
    id: "0004_native_evidence_triggers",
    sql: "",
    upgrade(raw) {
      // Detect prior schema/trigger state directly from sqlite_master (never from _pe_migrations).
      const triggers = raw
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'op_attempt'",
        )
        .all() as { name: string; sql: string | null }[];
      const triggerMap = new Map(triggers.map((t) => [t.name, t.sql ?? ""]));
      const needsTriggers =
        !triggerMap.has("op_attempt_native_cancelled_evidence_insert") ||
        !triggerMap.has("op_attempt_native_cancelled_evidence_update") ||
        !triggerMap.get("op_attempt_native_cancelled_evidence_insert")?.includes("NOT EXISTS") ||
        !triggerMap.get("op_attempt_outcome_immutable")?.includes("'cancelled'");
      if (needsTriggers) raw.exec(nativeEvidenceTriggers0004);

      // Audit rows affected by the earlier 6421f603f 0003 migration. Never fabricate evidence_sha:
      // attempts whose hash was cleared stay open/unknown and are counted and logged; only a
      // command.state downgrade whose op_attempt rows already match receipt_json (e.g. legacy
      // cancelled with NULL evidence) is deterministically restored.
      const db = drizzle({ client: raw });
      let clearedAttempts = 0;
      let after = "";
      for (;;) {
        const batch = db
          .select({
            id: command.id,
            json: command.receiptJson,
            dispatchedMs: command.dispatchedMs,
          })
          .from(command)
          .where(and(eq(command.state, "unknown"), gt(command.id, after)))
          .orderBy(command.id)
          .limit(256)
          .all();
        if (!batch.length) break;
        for (const row of batch) {
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(row.json);
          } catch {
            continue;
          }
          const stored = persistedReceiptSchema.safeParse(parsedJson);
          if (!stored.success || stored.data.body.kind !== "action") continue;
          const action = stored.data.body.value;
          if (action.state === "unknown") continue;
          const attempts = db.select().from(opAttempt).where(eq(opAttempt.commandId, row.id)).all();
          const attemptById = new Map(attempts.map((a) => [a.id, a]));
          let clearedHere = 0;
          let allMatchStored = action.steps.length > 0;
          for (const step of action.steps) {
            const attempt = attemptById.get(step.id);
            if (!attempt) {
              allMatchStored = false;
              continue;
            }
            if (
              attempt.kind === "native" &&
              (attempt.state === "open" || attempt.state === "unknown") &&
              attempt.evidenceSha === null &&
              (step.state === "succeeded" || step.state === "failed" || step.state === "cancelled")
            ) {
              clearedHere++;
              allMatchStored = false;
              continue;
            }
            if (attempt.state !== expectedAttemptState(step)) allMatchStored = false;
          }
          clearedAttempts += clearedHere;
          if (clearedHere === 0 && allMatchStored) {
            const restoredState =
              (action.state === "failed" || action.state === "cancelled") &&
              action.notDispatched &&
              row.dispatchedMs === null
                ? "refused"
                : action.state;
            db.update(command).set({ state: restoredState }).where(eq(command.id, row.id)).run();
          }
        }
        after = batch.at(-1)!.id;
      }
      if (clearedAttempts > 0) {
        console.warn(
          `pe-db: migration 0004_native_evidence_triggers preserved ${clearedAttempts} native attempt(s) whose evidence_sha was cleared by an earlier 0003 migration (kept open/unknown; no evidence fabricated)`,
        );
      }
    },
  },
];
