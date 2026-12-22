import { z } from "zod";
import { callerSchema } from "./caller.ts";
import { claimSchema, commandRefusalSchema, consumedSchema, workPathSchema } from "./command.ts";
import { nativeProcessSchema } from "./native-process.ts";
import {
  retainedConsumedSchema,
  retainedFootprintSchema,
  retainedOriginalTargetSchema,
  retainedRefusalSchema,
  retainedWorkKeySchema,
} from "./receipt-evidence.ts";
import { workKeySchema } from "./route-state.ts";
import { footprintSchema } from "./run-registry.ts";
import { executionTargetSchema } from "./target.ts";
export { nativeProcessSchema, type NativeProcess } from "./native-process.ts";

export {
  retainedOriginalTargetSchema,
  retainedWorkKeySchema,
  type RetainedWorkKey,
} from "./receipt-evidence.ts";
export { sameReceiptWork } from "./receipt-work.ts";

/** Observation only: an original whose public execution identity cannot be established. */
export const unavailableOriginalTargetSchema = z.strictObject({
  kind: z.literal("unavailable-original"),
  original: retainedOriginalTargetSchema,
});
export const receiptTargetSchema = z.union([
  executionTargetSchema,
  unavailableOriginalTargetSchema,
]);
/** One public outcome vocabulary across host receipts, Pea and the shell Timeline. */
const invocationOutcomeSchema = z.strictObject({
  id: z.string(),
  state: z.enum([
    "running",
    "refused",
    "stale",
    "cancelled",
    "succeeded",
    "failed",
    "outcome-unknown",
  ]),
  input: z.unknown(),
  reason: z.string().optional(),
  recovery: z.literal("retry").optional(),
  receiptId: z.string().optional(),
  snapshots: z.array(z.string()).optional(),
});
type InvocationOutcome = z.infer<typeof invocationOutcomeSchema>;

const stepIntent = z.object({
  id: z.string(),
  key: z.string(),
  kind: z.enum(["native", "file", "publication"]),
  input: z.unknown(),
  process: nativeProcessSchema.optional(),
  retired: z.literal(true).optional(),
  dispatchedAt: z.string().optional(),
  session: z.string().optional(),
  via: z.string().optional(),
});
const executionFailure = {
  evidence: z.object({ result: z.unknown() }).strict().optional(),
  error: z.string(),
  status: z.number(),
  nativeOutcome: z.string().optional(),
  issues: z
    .array(
      z.object({
        instancePath: z.string(),
        code: z.string(),
        message: z.string(),
        severity: z.string(),
        schemaPath: z.string().nullable().optional(),
        suggestion: z.string().nullable().optional(),
      }),
    )
    .optional(),
};
function stepStates<T extends z.ZodRawShape>(transport: T) {
  const intent = stepIntent.extend(transport);
  return z.discriminatedUnion("state", [
    intent.extend({ state: z.literal("running") }).strict(),
    intent
      .extend({
        state: z.literal("succeeded"),
        result: z.unknown().refine((value) => value !== undefined),
      })
      .strict(),
    intent
      .extend({
        state: z.literal("failed"),
        ...executionFailure,
        notDispatched: z.literal(true).optional(),
      })
      .strict(),
    intent.extend({ state: z.literal("unknown"), ...executionFailure }).strict(),
    // Cancelled is its own settled state: the op reached Revit, stopped at a checkpoint, and needs
    // no recovery read. Unknown means nobody knows; failed means the operation answered, and
    // notDispatched proves it never ran when present.
    intent
      .extend({
        state: z.literal("cancelled"),
        error: z.string(),
        status: z.number(),
        notDispatched: z.literal(true).optional(),
      })
      .strict(),
  ]);
}
/** A bridge reply or a decoded C# op receipt carries model-change evidence; dispatch transport stays immutable. */
const actionStepSchema = z.union([
  stepStates({
    transport: z.literal("bridge"),
    touched: z.lazy(() => touchedSchema).optional(),
    nativeEvidence: z.lazy(() => observedSchema).optional(),
    bridgeReply: z.enum(["touched", "missing-touched", "invalid-touched"]).optional(),
  }),
  stepStates({
    transport: z.literal("sdk").optional(),
    opReceipt: z.lazy(() => nativeReceiptSchema),
    touched: z.lazy(() => touchedSchema),
    nativeEvidence: z.lazy(() => observedSchema).optional(),
  }),
  stepStates({ transport: z.literal("sdk").optional() }),
]);
/** Host-filed receipt checkpoint. TODO: docs/features/routes/LEDGER.md#s7-b8dae54505 resolve these references in the owed ?at= viewer. */
const timelineSnapshotSchema = z.strictObject({
  id: z.string(),
  address: workKeySchema,
  workRevision: z.number().int().nonnegative(),
  readingHashes: z.record(z.string(), z.string()),
});

/** A capture an action produced, by the store that holds it: a picture, by its bytes. */
const captureRefSchema = z.strictObject({
  store: z.literal("picture"),
  sha: z.string().regex(/^[0-9a-f]{64}$/),
});

const retirement = z.strictObject({
  work: workKeySchema,
  route: z.string().min(1),
  paths: z.array(workPathSchema),
});
const actionRetirementsSchema = z.array(retirement);
// "unrecorded" is live too: a first declaration failure commits it with its failure step (PU-51a).
const retirementState = z.union([
  actionRetirementsSchema,
  z.literal(["none", "undecided", "unrecorded"]),
]);

const hexSha = z.string().regex(/^[0-9a-f]{64}$/);
const nonNeg = z.number().int().nonnegative();
const posInt = z.number().int().positive();
export const writeEvidenceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("op-attempt"), stepId: z.string().min(1) }),
  z.strictObject({ kind: z.literal("home-write"), seq: posInt, sha256: hexSha.nullable() }),
]);
const boundRetirementOf = <W extends z.ZodType>(work: W) =>
  z.strictObject({
    mode: z.enum(["tokens", "legacy-plan"]),
    admittedHomeWriteSeq: nonNeg,
    cells: z.array(
      z.strictObject({
        stepId: z.string().min(1).optional(),
        work,
        consumedAt: nonNeg,
        path: workPathSchema,
        valueHash: hexSha,
      }),
    ),
    confirmed: z.array(z.strictObject({ cellIndex: nonNeg, evidence: writeEvidenceSchema })),
    claimedHomeWrites: z.array(posInt).optional(),
  });

const boundRetirement = boundRetirementOf(workKeySchema);
export const retirementCellsSchema = boundRetirement.shape.cells.element
  .extend({ path: z.array(z.string()).min(1), stepId: z.string().regex(/\S/).optional() })
  .array();

const actionAttempt = z.object({
  retirements: retirementState,
  snapshots: z.array(timelineSnapshotSchema).optional(),
  /** Optional and never defaulted: a receipt written before this field decodes without it. */
  emitted: z.array(captureRefSchema).optional(),
  previewRef: z.string().min(1).optional(),
  boundRetirement: boundRetirement.optional(),
  id: z.string().min(1),
  key: z.string(),
  outcome: invocationOutcomeSchema.optional(),
  /** Host-minted; never read from the admission body. */
  caller: callerSchema,
  effects: footprintSchema.default([]),
  consumes: z.array(consumedSchema).default([]),
  claims: z.array(claimSchema).default([]),
  refusal: commandRefusalSchema.optional(),
  cancellationRequested: z.boolean().optional(),
  target: executionTargetSchema,
  input: z.record(z.string(), z.unknown()),
  steps: z.array(actionStepSchema),
  prepared: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("unprepared") }),
    z.strictObject({ state: z.literal("ready"), value: z.unknown() }),
  ]),
  recovery: z.array(z.strictObject({ stepId: z.string(), at: z.string(), evidence: z.unknown() })),
  startedAt: z.string(),
});
export function receiptStates<T extends z.ZodRawShape>(actionAttempt: z.ZodObject<T>) {
  return z.discriminatedUnion("state", [
    actionAttempt.extend({ state: z.literal("running") }).strict(),
    actionAttempt
      .extend({ state: z.literal("succeeded"), result: z.unknown().refine((v) => v !== undefined) })
      .strict(),
    actionAttempt
      .extend({
        state: z.literal("failed"),
        ...executionFailure,
        notDispatched: z.literal(true).optional(),
      })
      .strict(),
    actionAttempt.extend({ state: z.literal("unknown"), ...executionFailure }).strict(),
    actionAttempt
      .extend({
        state: z.literal("incomplete"),
        error: z.string(),
        status: z.number(),
        result: z.unknown(),
      })
      .strict(),
    actionAttempt
      .extend({
        state: z.literal("cancelled"),
        error: z.string(),
        status: z.number(),
        notDispatched: z.literal(true).optional(),
      })
      .strict(),
  ]);
}
export const retainedAttempt = actionAttempt.extend({
  // A missing record preserves the evidence and carries no retirement authority.
  retirements: z
    .union([
      z.array(retirement.extend({ work: retainedWorkKeySchema })),
      z.literal(["none", "undecided", "unrecorded"]),
    ])
    .default("unrecorded"),
  boundRetirement: boundRetirementOf(retainedWorkKeySchema).optional(),
  snapshots: z.array(timelineSnapshotSchema.extend({ address: retainedWorkKeySchema })).optional(),
  effects: retainedFootprintSchema.default([]),
  consumes: z.array(retainedConsumedSchema).default([]),
  refusal: retainedRefusalSchema.optional(),
  /** Retained rows written before basis removal carry `basis: null`; new rows omit it. */
  basis: z.null().optional(),
  target: retainedOriginalTargetSchema,
});
const actionReceiptDefinition = receiptStates(
  retainedAttempt.extend({ target: receiptTargetSchema }),
);
export type ActionReceipt = z.infer<typeof actionReceiptDefinition>;
export const actionReceiptStateSchema = z.enum(
  actionReceiptDefinition.options.map((option) => option.shape.state.value),
);
export const actionReceiptSchema: z.ZodType<ActionReceipt> = actionReceiptDefinition.overwrite(
  (row) => ({ ...row, outcome: invocationOutcome(row) }),
);

const statusAttempt = retainedAttempt
  .extend({ target: receiptTargetSchema })
  .omit({ steps: true, prepared: true, recovery: true, retirements: true });
const actionStatusDefinition = z.discriminatedUnion("state", [
  statusAttempt.extend({ state: z.literal("running") }),
  statusAttempt.extend({ state: z.literal("succeeded") }),
  statusAttempt.extend({
    state: z.literal("failed"),
    ...executionFailure,
    notDispatched: z.literal(true).optional(),
  }),
  statusAttempt.extend({ state: z.literal("unknown"), ...executionFailure }),
  statusAttempt.extend({ state: z.literal("incomplete"), error: z.string(), status: z.number() }),
  statusAttempt.extend({
    state: z.literal("cancelled"),
    error: z.string(),
    status: z.number(),
    notDispatched: z.literal(true).optional(),
  }),
]);
export type ActionStatus = z.infer<typeof actionStatusDefinition>;
export const actionStatusSchema: z.ZodType<ActionStatus> = actionStatusDefinition.overwrite(
  (row) => ({ ...row, outcome: invocationOutcome(row) }),
);

export const nativeReceiptSchema = z.object({
  requestId: z.string(),
  key: z.string(),
  pid: z.number().int(),
  processStartUtc: z.string(),
  verdict: z.string(),
});
export type NativeReceipt = z.infer<typeof nativeReceiptSchema>;

/** A view is named with its document: an op can touch more than one. */
const viewRefSchema = z.strictObject({
  documentKey: z.string(),
  uniqueId: z.string(),
  id: z.number().int(),
});
const changed = {
  transactions: z.array(z.string()),
  added: z.number().int().nonnegative(),
  modified: z.number().int().nonnegative(),
  deleted: z.number().int().nonnegative(),
};
/** What one native call did to the document. Filled by the scope and the change monitor, never by
 * an op. Omitted from what Pea reads when "none". `restoreFailed` and `unknown`
 * raise one notice at the terminal write. The C# twin is `Touched` in Pe.Shared.HostContracts
 * `Bridge/Touched.cs`; both assert `tests/fixtures/receipt-response.fixture.json`. */
export const touchedSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("none") }),
  z.strictObject({ kind: z.literal("rolledBack") }),
  z.strictObject({ kind: z.literal("restored"), views: z.array(viewRefSchema) }),
  z.strictObject({
    kind: z.literal("restoreFailed"),
    views: z
      .array(
        z.strictObject({
          view: viewRefSchema,
          left: z.array(
            z.enum(["crop", "scopeBox", "annotationCrop", "sheetFilter", "phase", "phaseFilter"]),
          ),
        }),
      )
      .min(1),
  }),
  z.strictObject({ kind: z.literal("wrote"), ...changed }),
  z.strictObject({
    kind: z.literal("unknown"),
    reason: z.enum([
      "lost-response",
      "cancelled-mid-effect",
      "process-exit",
      "posted-command",
      "overlapped",
    ]),
  }),
]);
export type Touched = z.infer<typeof touchedSchema>;
const legacyUnauthorizedTouchedSchema = z.strictObject({
  kind: z.literal("unauthorized"),
  ...changed,
});
/**
 * Normalizes persisted steps carrying the retired exact `touched.unauthorized` payload into
 * `touched.wrote`, preserving transaction names and all counts on read without weakening live wire
 * `touchedSchema`. Malformed inputs stay untouched so strict validation still rejects them.
 */
export function normalizePersistedReceipt<T>(raw: T): T {
  if (typeof raw !== "object" || raw === null || !("steps" in raw) || !Array.isArray(raw.steps))
    return raw;
  let normalized = false;
  const steps = raw.steps.map((step: unknown) => {
    if (typeof step !== "object" || step === null || !("touched" in step)) return step;
    const legacy = legacyUnauthorizedTouchedSchema.safeParse(
      (step as { readonly touched: unknown }).touched,
    );
    if (!legacy.success) return step;
    normalized = true;
    return { ...step, touched: { ...legacy.data, kind: "wrote" as const } };
  });
  return normalized ? ({ ...raw, steps } as T) : raw;
}
/** The least every evidence record states (C# `IObserved`). A null or absent revision is no
 * source-revision proof: the observed basis is unavailable, never 0 or "current". The domain's own
 * members (Space's sources and manifest) ride beside these two and are kept. */
export const observedSchema = z.looseObject({
  documentKey: z.string(),
  revision: z.number().int().nullish(),
});
export type Observed = z.infer<typeof observedSchema>;

/** A projection of the durable receipt, never a second writable outcome. */
export function invocationOutcome(row: ActionReceipt | ActionStatus): InvocationOutcome {
  const reason = "error" in row ? row.error : undefined;
  const state: InvocationOutcome["state"] =
    row.state === "unknown" || row.state === "incomplete"
      ? "outcome-unknown"
      : row.refusal
        ? row.refusal.kind === "stale" || row.refusal.kind === "stale_revision"
          ? "stale"
          : "refused"
        : row.state === "failed" && row.notDispatched
          ? "refused"
          : row.state;
  return {
    id: row.id,
    state,
    input: row.input,
    receiptId: row.id,
    ...(reason ? { reason } : {}),
    snapshots: row.snapshots?.map((snapshot) => snapshot.id) ?? [],
    ...(state === "refused" &&
    row.state === "failed" &&
    row.notDispatched &&
    row.refusal?.kind !== "invalid" &&
    row.refusal?.kind !== "claimed"
      ? { recovery: "retry" as const }
      : {}),
  };
}

export type DetachedAction = {
  state: "detached";
  id: string;
  key: string;
  acceptance: "admitted" | "unknown";
};
