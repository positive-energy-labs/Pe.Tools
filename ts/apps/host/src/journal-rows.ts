import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  canonicalRouteInput,
  persistedReceiptSchema,
  projectReceipt,
  type ActionStep,
  type Receipt,
} from "@pe/agent-contracts";
import type { OpAttemptState, PeDb } from "@pe/host-internal/sqlite";
import { raiseFactFloor } from "./host-facts.ts";

/**
 * The action journal's rows in `pe.db` (ADR 0067 Contract 1). The journal keeps its projection in
 * memory and reads these once per process; every write is one transaction through `writeJournal`.
 */

const sha256 = (value: unknown) =>
  createHash("sha256").update(canonicalRouteInput(value)).digest("hex");
const ms = (at: string | undefined) => {
  const parsed = at ? Date.parse(at) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
};

type StoredAction = {
  readonly id: string;
  readonly key: string;
  readonly target: unknown;
  readonly input: unknown;
  readonly state: string;
  readonly notDispatched?: boolean;
  readonly caller?: { readonly kind?: string; readonly run?: { thread: string; turn: string } };
  readonly steps: readonly ActionStep[];
  readonly claims: readonly { readonly kind: string }[];
  readonly consumes: readonly { readonly kind: string }[];
};
type StoredReceipt = {
  readonly id: string;
  readonly revision: number;
  readonly body: { readonly kind: string; readonly value?: StoredAction; readonly run?: unknown };
};

/** The T3 join key (`thread:turn`) a receipt names, when its caller is a Pea run. */
function runRef(receipt: StoredReceipt): string | null {
  const run = receipt.body.kind === "action" ? receipt.body.value?.caller?.run : receipt.body.run;
  if (run && typeof run === "object" && "thread" in run && "turn" in run)
    return `${String(run.thread)}:${String(run.turn)}`;
  return null;
}

/** ADR 0050 vocabulary: a refusal proved nothing ran; an unknown after dispatch is open. */
function attemptState(step: ActionStep): OpAttemptState {
  switch (step.state) {
    case "running":
      return step.dispatchedAt ? "dispatched" : "pending";
    case "succeeded":
      return "succeeded";
    // Refused means never sent. A step the native side turned away after its POST went out was
    // dispatched, so its answer is a failed (or cancelled) outcome with evidence.
    case "failed":
      return step.notDispatched && !step.dispatchedAt ? "refused" : "failed";
    case "cancelled":
      return step.notDispatched && !step.dispatchedAt ? "refused" : "cancelled";
    case "unknown":
      return step.dispatchedAt ? "open" : "unknown";
  }
}
/** What a settled step's answer said; a native outcome is bound to this hash forever. */
const evidenceSha = (step: ActionStep) =>
  step.state === "succeeded"
    ? sha256({
        state: step.state,
        result: step.result,
        opReceipt: "opReceipt" in step ? step.opReceipt : undefined,
      })
    : step.state === "failed"
      ? sha256({
          state: step.state,
          error: step.error,
          status: step.status,
          evidence: step.evidence,
          nativeOutcome: step.nativeOutcome,
          opReceipt: "opReceipt" in step ? step.opReceipt : undefined,
        })
      : null;

function commandState(action: StoredAction, dispatched: boolean) {
  return (action.state === "failed" || action.state === "cancelled") &&
    action.notDispatched &&
    !dispatched
    ? "refused"
    : action.state;
}

function writeCommand(
  raw: DatabaseSync,
  receipt: StoredReceipt,
  action: StoredAction,
  stored: string,
  seq: number,
  incarnation: string,
  now: number,
) {
  const dispatched = action.steps
    .map((step) => ms(step.dispatchedAt))
    .filter((at): at is number => at !== null);
  raw
    .prepare(
      `INSERT INTO command (id, receipt_id, revision, key, intent_sha, run_ref, state, dispatched_ms,
         receipt_json, first_seq, created_ms, updated_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         revision = excluded.revision, state = excluded.state,
         dispatched_ms = coalesce(command.dispatched_ms, excluded.dispatched_ms),
         receipt_json = excluded.receipt_json, updated_ms = excluded.updated_ms`,
    )
    .run(
      action.id,
      receipt.id,
      receipt.revision,
      action.key,
      sha256({ key: action.key, target: action.target, input: action.input }),
      runRef(receipt),
      commandState(action, dispatched.length > 0),
      dispatched.length ? Math.min(...dispatched) : null,
      stored,
      seq,
      now,
      now,
    );
  const fence =
    action.target && typeof action.target === "object" && "fence" in action.target
      ? JSON.stringify(action.target.fence)
      : null;
  const attempt = raw.prepare(
    `INSERT INTO op_attempt (command_id, id, ord, kind, op_key, incarnation, open_fence, state,
       dispatched_ms, evidence_sha)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (command_id, id) DO UPDATE SET
       ord = excluded.ord, state = excluded.state,
       incarnation = CASE WHEN op_attempt.dispatched_ms IS NULL THEN excluded.incarnation ELSE op_attempt.incarnation END,
       dispatched_ms = coalesce(op_attempt.dispatched_ms, excluded.dispatched_ms),
       evidence_sha = excluded.evidence_sha`,
  );
  action.steps.forEach((step, ord) =>
    attempt.run(
      action.id,
      step.id,
      ord,
      step.kind,
      step.key,
      incarnation,
      step.kind === "native" ? fence : null,
      attemptState(step),
      ms(step.dispatchedAt),
      evidenceSha(step),
    ),
  );
  raw.prepare("DELETE FROM command_claim WHERE command_id = ?").run(action.id);
  const claim = raw.prepare(
    "INSERT INTO command_claim (command_id, ord, kind, claim_json) VALUES (?, ?, ?, ?)",
  );
  action.claims.forEach((value, ord) =>
    claim.run(action.id, ord, value.kind, JSON.stringify(value)),
  );
  raw.prepare("DELETE FROM command_consumes WHERE command_id = ?").run(action.id);
  const consumed = raw.prepare(
    "INSERT INTO command_consumes (command_id, ord, kind, consumed_json) VALUES (?, ?, ?, ?)",
  );
  action.consumes.forEach((value, ord) =>
    consumed.run(action.id, ord, value.kind, JSON.stringify(value)),
  );
}

/**
 * One journal commit: each fresh opaque-id mapping, then each receipt revision in publication order
 * as a `host_fact`, with an action's revision also upserting its `command` and `op_attempt` rows.
 * The `CHECK`s and triggers refuse a revision that would contradict ADR 0050; the whole commit
 * then rolls back and the journal's projection is left as it was.
 */
export function writeJournal(
  db: PeDb,
  commit: {
    readonly mappings: readonly (readonly [string, string])[];
    readonly receipts: readonly { readonly receipt: Receipt; readonly stored: unknown }[];
    readonly incarnation: string;
    readonly now: number;
  },
): Promise<void> {
  return db.write("journal.commit", (raw) => {
    const mapping = raw.prepare("INSERT INTO kv (ns, key, value) VALUES ('opaque', ?, ?)");
    for (const [key, id] of commit.mappings) mapping.run(key, id);
    const fact = raw.prepare(
      "INSERT INTO host_fact (kind, run_ref, payload_json, created_ms) VALUES ('receipt', ?, ?, ?) RETURNING seq",
    );
    for (const { stored } of commit.receipts) {
      const receipt = stored as StoredReceipt;
      const json = JSON.stringify(stored);
      const { seq } = fact.get(runRef(receipt), json, commit.now) as { readonly seq: number };
      if (receipt.body.kind === "action" && receipt.body.value)
        writeCommand(raw, receipt, receipt.body.value, json, seq, commit.incarnation, commit.now);
    }
  });
}

/** Drop expired telemetry facts and opaque ids nothing retained names. */
export function pruneJournal(
  db: PeDb,
  expired: { readonly facts: readonly string[]; readonly mappings: readonly string[] },
): Promise<void> {
  return db.write("journal.prune", (raw) => {
    raiseFactFloor(
      raw,
      raw
        .prepare(
          `DELETE FROM host_fact WHERE kind = 'receipt'
             AND json_extract(payload_json, '$.body.kind') <> 'action'
             AND json_extract(payload_json, '$.id') IN (SELECT value FROM json_each(?))
           RETURNING seq`,
        )
        .all(JSON.stringify(expired.facts)) as unknown as { readonly seq: number }[],
    );
    const mapping = raw.prepare("DELETE FROM kv WHERE ns = 'opaque' AND key = ?");
    for (const key of expired.mappings) mapping.run(key);
  });
}

const decode = (json: string): Receipt | null => {
  try {
    return projectReceipt(persistedReceiptSchema.parse(JSON.parse(json)));
  } catch (error) {
    // A row the current decoder refuses grants no retained or resumed authority.
    console.warn("action-journal: a stored receipt no longer decodes and is skipped", error);
    return null;
  }
};

/** Every retained receipt in first-publication order, and every opaque-id mapping. */
export function journalRows(db: PeDb): {
  readonly receipts: readonly Receipt[];
  readonly mappings: readonly (readonly [string, string])[];
} {
  const rows = db.raw
    .prepare(
      `SELECT first_seq AS seq, receipt_json AS json FROM command
       UNION ALL
       SELECT seq, payload_json AS json FROM host_fact
        WHERE kind = 'receipt' AND json_extract(payload_json, '$.body.kind') <> 'action'
       ORDER BY seq`,
    )
    .all() as unknown as { readonly json: string }[];
  const mappings = db.raw
    .prepare("SELECT key, value FROM kv WHERE ns = 'opaque'")
    .all() as unknown as { readonly key: string; readonly value: string }[];
  return {
    receipts: rows.flatMap(({ json }) => decode(json) ?? []),
    mappings: mappings.map(({ key, value }) => [key, value] as const),
  };
}
