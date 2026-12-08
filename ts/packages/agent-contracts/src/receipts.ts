import { documentActTargetSchema } from "./document-key.ts";
import { OP_RESULT_STATES } from "@pe/host-contracts/pe-revit-contract";
import { z } from "zod";
import { documentKeySchema } from "./document-key.ts";
import {
  actionReceiptSchema,
  nativeProcessSchema,
  persistedActionReceiptSchema,
  projectActionReceipt,
  persistActionReceipt,
} from "./action-receipts.ts";
import { callerRunRefSchema, identityRefusalCodes, refusalCodes } from "./caller.ts";
import { routeKeys } from "./route-address.ts";
import { shellRefusalCodes } from "./shell-state.ts";

const uuid = z.uuid();
const token = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/);
const count = z.number().int().nonnegative();
const milliseconds = z.number().finite().nonnegative();
export const receiptComponentSchema = z.enum(["host", "web", "revit", "pea", "tray", "installer"]);
export const receiptStampSchema = z
  .strictObject({
    installId: uuid,
    processSessionId: uuid,
    component: receiptComponentSchema,
    lane: z.enum(["dev", "installed"]),
    version: token,
    build: token,
    commit: z.string().regex(/^[0-9a-f]{40}$/),
  })
  .readonly();
export type ReceiptStamp = z.infer<typeof receiptStampSchema>;
export const receiptJoinSchema = z
  .strictObject({
    actionId: uuid.optional(),
    requestId: uuid,
    parentRequestId: uuid.optional(),
    browserSessionId: uuid.optional(),
    threadId: uuid.optional(),
    turnId: uuid.optional(),
  })
  .readonly();
export type ReceiptJoin = z.infer<typeof receiptJoinSchema>;

export const receiptFaultCodeSchema = z.enum([
  "reading.timeout",
  "reading.failed",
  "stream.failed",
  "host.failed",
  "host.unreachable",
  "pane.failed",
  "parts.failed",
  "native.failed",
  "turn.failed",
  // A harness failure's closed `EndpointFailure.kind`; `other` stays `turn.failed`.
  "turn.billing",
  "turn.auth",
  "turn.unreachable",
  "turn.model",
  "action.failed",
  "mcp.failed",
  "update.failed",
  "telemetry.dropped",
  "telemetry.persistence-failed",
  "identity.unavailable",
  "process.uncaught",
  "process.unhandled-rejection",
  "bridge.failed",
  "navigation",
  // The SDK service claim refused this host (policy, owner, or exhausted retries) before it served.
  "claim.refused",
]);
export type ReceiptFaultCode = z.infer<typeof receiptFaultCodeSchema>;
/** Why a request was refused: every closed admission code; `refused` when a door names none. */
export const receiptReasonCodeSchema = z.enum([
  ...refusalCodes,
  ...identityRefusalCodes,
  "refused",
]);
export type ReceiptReasonCode = z.infer<typeof receiptReasonCodeSchema>;
export const receiptEvidenceRefSchema = z.strictObject({
  path: z.string().min(1),
  target: documentKeySchema.optional(),
});
export const exactSdkReceiptRefSchema = z.strictObject({
  requestId: uuid,
  key: z.string().min(1),
  process: nativeProcessSchema,
  target: documentKeySchema.optional(),
});
// The host can also record missing or indeterminate evidence.
export const nativeVerdictSchema = z.enum([...OP_RESULT_STATES, "missing", "unknown"]);
const nativeReceiptBody = z.strictObject({
  kind: z.literal("native"),
  verdict: nativeVerdictSchema,
  localRef: exactSdkReceiptRefSchema,
});
const outcome = z.enum(["succeeded", "failed", "cancelled", "unknown", "incomplete", "refused"]);
export const receiptUsageEventSchema = z.enum([
  "app_boot",
  "version_mismatch",
  "host_op",
  "ribbon_click",
  "palette_action",
  "reading_timeout",
  "reading_failure",
  "stream_fault",
  "host_fault",
  "telemetry_dropped",
  "refusal_count",
  "update_outcome",
  "$exception",
]);
/** Closed field names; registry-valued labels are validated again by the export owner. */
export const receiptCountersSchema = z.strictObject({
  count: count.optional(),
  durationMs: milliseconds.optional(),
  elapsedMs: milliseconds.optional(),
  toolCount: count.optional(),
  status: z.number().int().min(100).max(599).optional(),
  outcome: outcome.optional(),
  faultCode: receiptFaultCodeSchema.optional(),
  op: token.optional(),
  originClass: z.enum(["human", "pea", "page", "external", "system"]).optional(),
  tsOnly: z.boolean().optional(),
  revitVersion: token.optional(),
  hostVersion: token.optional(),
  commandCode: token.optional(),
  palette: token.optional(),
  tab: token.optional(),
  itemKind: token.optional(),
  mode: token.optional(),
  readingKind: token.optional(),
  streamKind: token.optional(),
  routeCode: token.optional(),
  reasonCode: receiptReasonCodeSchema.optional(),
  phase: z
    .enum(["started", "finished", "failed", "available", "applying", "restarting"])
    .optional(),
  candidateVersion: token.optional(),
  /** The installed version an update replaced; the export owner validates it as a version. */
  fromVersion: token.optional(),
  /** An update's phase timings. Every field is a bounded whole-millisecond count, never text. */
  downloadMs: milliseconds.optional(),
  handoffWaitMs: milliseconds.optional(),
  installMs: milliseconds.optional(),
  packageVerificationMs: milliseconds.optional(),
  fileRemovalMs: milliseconds.optional(),
  fileCopyMs: milliseconds.optional(),
  hostStartMs: milliseconds.optional(),
  trayReadyMs: milliseconds.optional(),
  /** Host boot: process start to the bound listener, the service claim, its attempts, and whether an update handoff preceded it. */
  bootToListenMs: milliseconds.optional(),
  claimMs: milliseconds.optional(),
  claimAttempts: z.number().int().positive().optional(),
  postUpdate: z.boolean().optional(),
  /** An update's first unfinished leg (an SDK-owned name) and that leg's exit code. */
  failedLeg: token.optional(),
  exitCode: z.number().int().optional(),
  producer: receiptComponentSchema.optional(),
  /** Pe.Tools add-in manifests Revit can load that are not this install's own. */
  foreignAddinCount: count.optional(),
  foreignAddinYears: z
    .array(z.string().regex(/^\d{4}$/))
    .max(16)
    .optional(),
});
export const safeMcpMetadataSchema = z.strictObject({
  sessionId: uuid.optional(),
  source: z.literal("server"),
  toolName: token.optional(),
  durationMs: milliseconds.optional(),
  isError: z.boolean().optional(),
  inputKeys: z.array(token).max(64).optional(),
  clientName: token.optional(),
  clientVersion: token.optional(),
  protocolVersion: token.optional(),
  serverName: token,
  serverVersion: token,
  serverBuild: token,
  faultCode: receiptFaultCodeSchema.optional(),
});
const machineReadingLegSchema = z.enum([
  "sessions",
  "attachments",
  "actions",
  "host",
  "peers",
  "years",
  "providers",
  "share",
  "update",
  "holdings",
]);
export type MachineReadingLeg = z.infer<typeof machineReadingLegSchema>;

export const navigationReceiptSchema = z.strictObject({
  source: z.enum([
    "address",
    "link",
    "history",
    "plus",
    "picker",
    "find",
    "typed",
    "select",
    "close",
    "duplicate",
    "work",
    "page",
    "pea",
    "pane",
    "chat",
  ]),
  destination: z.enum(routeKeys).nullable(),
  history: z.enum(["push", "replace", "back", "forward", "none"]),
  place: uuid.nullable(),
  refusal: z
    .enum([
      ...shellRefusalCodes,
      ...identityRefusalCodes,
      ...refusalCodes,
      "invalid-place-link",
      "timeout",
      "failed",
      "refused",
      "superseded",
      "route.refused",
    ])
    .nullable(),
});
export type NavigationReceipt = z.infer<typeof navigationReceiptSchema>;

const diagnosticReceipt = z.strictObject({
  kind: z.literal("diagnostic"),
  code: receiptFaultCodeSchema,
  elapsedMs: milliseconds.optional(),
  localRef: receiptEvidenceRefSchema.optional(),
  readingKind: token.optional(),
  readingLeg: machineReadingLegSchema.optional(),
  streamKind: token.optional(),
  routeCode: token.optional(),
  navigation: navigationReceiptSchema.optional(),
});
const usageReceipt = z.strictObject({
  kind: z.literal("usage"),
  event: receiptUsageEventSchema,
  counters: receiptCountersSchema,
});
export const receiptBodySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("action"), value: actionReceiptSchema }),
  z.strictObject({
    kind: z.literal("queue"),
    op: z.string().min(1),
    phase: z.enum(["queued", "started"]),
    depth: z.number().int().positive(),
    waitMs: milliseconds.optional(),
    processSessionId: uuid,
  }),
  nativeReceiptBody,
  z.strictObject({
    kind: z.literal("document-read"),
    target: documentActTargetSchema,
    run: callerRunRefSchema,
  }),
  // No writer: the session engine is the one record of runs. Kept so retained journals decode.
  z.strictObject({
    kind: z.literal("turn"),
    phase: z.enum(["started", "finished", "failed"]),
    code: receiptFaultCodeSchema.optional(),
    durationMs: milliseconds.optional(),
    toolCount: count.optional(),
  }),
  diagnosticReceipt,
  usageReceipt,
  z.strictObject({
    kind: z.literal("mcp"),
    event: z.enum(["$mcp_tool_call", "$mcp_initialize", "$exception"]),
    metadata: safeMcpMetadataSchema,
  }),
  z.strictObject({
    kind: z.literal("feedback"),
    explicitHumanSubmit: z.literal(true),
    localRef: receiptEvidenceRefSchema.extend({ feedbackId: uuid }),
  }),
]);
export type ReceiptBody = z.infer<typeof receiptBodySchema>;
export type ReceiptFact = Exclude<ReceiptBody, { kind: "action" }>;
/** Native producer; the host owns the installation and verifies the process identity and lane. */
export const receiptProducerSchema = z.strictObject({
  schema: z.literal(1),
  id: uuid,
  at: z.iso.datetime(),
  join: z.strictObject({ requestId: uuid }),
  body: z.discriminatedUnion("kind", [usageReceipt, diagnosticReceipt, nativeReceiptBody]),
  emitter: z.strictObject({
    version: z.string().max(128).nullable(),
    build: z.string().max(128).nullable(),
    commit: z.string().max(128).nullable(),
  }),
});
export type ReceiptProducer = z.infer<typeof receiptProducerSchema>;
const receiptEnvelope = z.strictObject({
  schema: z.literal(1),
  id: uuid,
  revision: z.number().int().positive(),
  at: z.iso.datetime(),
  // Historical/local-only evidence has no admitted emitter identity. Never backfill it with
  // the current host's build. Export requires a non-null stamp.
  stamp: receiptStampSchema.nullable(),
  join: receiptJoinSchema,
  body: receiptBodySchema,
});
export const receiptSchema = receiptEnvelope
  .refine(
    (r) => r.body.kind !== "native" || r.body.localRef.requestId === r.join.requestId,
    "Native receipt joins must retain the exact SDK request UUID",
  )
  .readonly();
export type Receipt = z.infer<typeof receiptSchema>;
const [actionBody, ...otherBodies] = receiptBodySchema.options;
export const persistedReceiptSchema = receiptEnvelope
  .extend({
    body: z.discriminatedUnion("kind", [
      actionBody.extend({ value: persistedActionReceiptSchema }),
      ...otherBodies,
    ]),
  })
  .refine(
    (r) => r.body.kind !== "native" || r.body.localRef.requestId === r.join.requestId,
    "Native receipt joins must retain the exact SDK request UUID",
  )
  .readonly();
export type PersistedReceipt = z.infer<typeof persistedReceiptSchema>;
export function projectReceipt(receipt: PersistedReceipt): Receipt {
  return {
    ...receipt,
    body:
      receipt.body.kind === "action"
        ? { ...receipt.body, value: projectActionReceipt(receipt.body.value) }
        : receipt.body,
  };
}
export function persistReceipt(receipt: Receipt): PersistedReceipt {
  return {
    ...receipt,
    body:
      receipt.body.kind === "action"
        ? { ...receipt.body, value: persistActionReceipt(receipt.body.value) }
        : receipt.body,
  };
}
export const receiptQuerySchema = z.strictObject({
  kinds: z.array(z.enum(receiptBodySchema.options.map((s) => s.shape.kind.value))).optional(),
  actionId: uuid.optional(),
  requestId: uuid.optional(),
  threadId: uuid.optional(),
  after: z.iso.datetime().optional(),
});
export type ReceiptQuery = z.infer<typeof receiptQuerySchema>;
export interface ReceiptReader {
  read(query: ReceiptQuery): Promise<Receipt[]>;
  /** Future committed revisions only. Read plus subscribe consumers dedupe by id/revision. */
  subscribe(query: ReceiptQuery, consume: (receipt: Receipt) => void): () => void;
}
export function receiptMatches(receipt: Receipt, query: ReceiptQuery): boolean {
  return (
    (!query.kinds || query.kinds.includes(receipt.body.kind)) &&
    (!query.actionId || receipt.join.actionId === query.actionId) &&
    (!query.requestId || receipt.join.requestId === query.requestId) &&
    (!query.threadId || receipt.join.threadId === query.threadId) &&
    (!query.after || receipt.at > query.after)
  );
}
