import { z } from "zod";
import { documentKeySchema, openFenceSchema } from "./document-key.ts";
import { callerSchema } from "./caller.ts";
import { claimSchema, commandRefusalSchema, consumedSchema } from "./command.ts";
import { workPathSchema } from "../work-key.ts";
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
import type { WriteReceipt } from "../../generated/host-ops.generated.ts";
import { nativeDefinitionSchema } from "../native-schemas.ts";
export { nativeProcessSchema, type NativeProcess } from "./native-process.ts";

export {
  retainedOriginalTargetSchema,
  retainedWorkKeySchema,
  type RetainedWorkKey,
} from "./receipt-evidence.ts";
export { sameReceiptWork } from "./receipt-work.ts";

export const unavailableOriginalTargetSchema = z.strictObject({
  kind: z.literal("unavailable-original"),
  original: retainedOriginalTargetSchema,
});
export const receiptTargetSchema = z.union([
  executionTargetSchema,
  unavailableOriginalTargetSchema,
]);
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
const actionStepSchema = z.union([
  stepStates({
    transport: z.literal("bridge"),
    touched: z.lazy(() => touchedSchema).optional(),
    nativeEvidence: z.lazy(() => observedSchema).optional(),
    bridgeReply: z.enum(["touched", "missing-touched", "invalid-touched"]).optional(),
  }),
  stepStates({
    transport: z.literal("sdk").optional(),
    opReceipt: z.lazy(() => nativeReceiptSchema).optional(),
    touched: z.lazy(() => touchedSchema).optional(),
    nativeEvidence: z.lazy(() => observedSchema).optional(),
  }),
]);
const timelineSnapshotSchema = z.strictObject({
  id: z.string(),
  address: workKeySchema,
  workRevision: z.number().int().nonnegative(),
  readingHashes: z.record(z.string(), z.string()),
});

const captureRefSchema = z.strictObject({
  store: z.literal("picture"),
  sha: z.string().regex(/^[0-9a-f]{64}$/),
});

const retirement = z.strictObject({
  work: workKeySchema,
  route: z.string().min(1),
  paths: z.array(workPathSchema),
  changed: z.array(workPathSchema).optional(),
});
const actionRetirementsSchema = z.array(retirement);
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
const cellProof = z.union([
  z.literal(["success", "heal", "put-back", "refused"]),
  z.strictObject({ parameter: nonNeg }),
  z.strictObject({ families: z.array(z.string()).min(1), converged: z.boolean() }),
  z.strictObject({ kind: z.string(), id: z.number().optional() }),
  z.strictObject({ uniqueId: z.string(), field: z.string(), value: z.json() }),
  z.strictObject({ adopted: z.string() }),
  z.strictObject({ updated: nonNeg }),
]);
export type CellProof = z.infer<typeof cellProof>;
const targetOutcome = z.strictObject({
  path: workPathSchema,
  state: z.enum(["committed", "refused", "unknown"]),
});
const boundRetirementOf = <W extends z.ZodType>(work: W) =>
  z.strictObject({
    mode: z.enum(["tokens", "legacy-plan"]),
    admittedHomeWriteSeq: nonNeg,
    cells: z.array(
      z.strictObject({
        stepId: z.string().min(1).optional(),
        proof: cellProof.optional(),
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

export const stagedPlanSchema = z.strictObject({
  planId: z.string().min(1),
  kind: z.string().min(1),
  documentKey: documentKeySchema,
  source: documentKeySchema,
  openFence: openFenceSchema,
  changeRevision: z.int().nonnegative(),
  payload: z.unknown(),
  diff: z.unknown(),
  keepProof: z
    .strictObject({
      generation: z.uuid(),
      digest: z.string().min(1),
      members: z
        .array(
          z.strictObject({ uniqueId: z.string().min(1), geometry: z.array(z.number()).min(3) }),
        )
        .min(1),
    })
    .optional(),
  fingerprint: z.string(),
  state: z.enum(["staged", "committed", "discarded", "invalidated"]),
  settlement: z.strictObject({ id: z.string(), reason: z.string().optional() }).optional(),
});
export type StagedPlan = z.infer<typeof stagedPlanSchema>;

const actionAttempt = z.object({
  runId: z.string().min(1).optional(),
  stagedPlan: stagedPlanSchema.optional(),
  retirements: retirementState,
  targets: z.array(targetOutcome).optional(),
  suggestionsWaiting: posInt.optional(),
  snapshots: z.array(timelineSnapshotSchema).optional(),
  emitted: z.array(captureRefSchema).optional(),
  previewRef: z.string().min(1).optional(),
  boundRetirement: boundRetirement.optional(),
  id: z.string().min(1),
  key: z.string(),
  outcome: invocationOutcomeSchema.optional(),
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

const viewRefSchema = z.strictObject({
  documentKey: z.string(),
  uniqueId: z.string(),
  id: z.number().int(),
});
const writeReceiptSchema = z.lazy(() => nativeDefinitionSchema<WriteReceipt>("WriteReceipt"));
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
  z.strictObject({ kind: z.literal("wrote"), record: writeReceiptSchema }),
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
const count = z.number().int().nonnegative();
const countsOnlyTouchedSchema = z.strictObject({
  kind: z.enum(["wrote", "unauthorized"]),
  transactions: z.array(z.string()),
  added: count,
  modified: count,
  deleted: count,
});
const unnamed = (total: number) => ({ elements: [], total, unknown: total });
export function normalizePersistedReceipt<T>(raw: T): T {
  if (typeof raw !== "object" || raw === null || !("steps" in raw) || !Array.isArray(raw.steps))
    return raw;
  const { basis, ...rest } = raw as T & { readonly basis?: unknown };
  const steps = raw.steps.map((step: unknown) => {
    if (typeof step !== "object" || step === null || !("touched" in step)) return step;
    const old = countsOnlyTouchedSchema.safeParse((step as { readonly touched: unknown }).touched);
    if (!old.success) return step;
    const record: WriteReceipt = {
      added: unnamed(old.data.added),
      modified: unnamed(old.data.modified),
      deleted: unnamed(old.data.deleted),
      transactions: old.data.transactions,
      kept: true,
      summary: "An earlier build recorded this write as counts only.",
      gap: true,
      failures: [],
      overlapped: false,
    };
    return { ...step, touched: { kind: "wrote" as const, record } };
  });
  return { ...(basis === null ? rest : raw), steps } as T;
}
export const observedSchema = z.looseObject({
  documentKey: z.string(),
  revision: z.number().int().nullish(),
});
export type Observed = z.infer<typeof observedSchema>;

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
