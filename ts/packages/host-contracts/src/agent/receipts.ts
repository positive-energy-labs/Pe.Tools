import { z } from "zod";
import { OP_RESULT_STATES } from "../sdk-contract.ts";
import { actionReceiptSchema, nativeProcessSchema } from "./action-receipts.ts";
import { documentActTargetSchema, documentKeySchema } from "./document-key.ts";

import { callerRunRefSchema, identityRefusalCodes, refusalCodes } from "./caller.ts";
import { routeKeys } from "./route-address.ts";
import { shellRefusalCodes } from "./shell-state.ts";

const uuid = z.uuid();
export const receiptLabelSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/);
const count = z.number().int().nonnegative();
const milliseconds = z.number().finite().nonnegative();
export const receiptComponentSchema = z.enum(["host", "web", "revit", "pea", "tray", "installer"]);

const receiptFaultCodeSchema = z.enum([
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
const receiptEvidenceRefSchema = z.strictObject({
  path: z.string().min(1),
  target: documentKeySchema.optional(),
});
const exactSdkReceiptRefSchema = z.strictObject({
  requestId: uuid,
  key: z.string().min(1),
  process: nativeProcessSchema,
  target: documentKeySchema.optional(),
});
// The host can also record missing or indeterminate evidence.
const nativeVerdictSchema = z.enum([...OP_RESULT_STATES, "missing", "unknown"]);
const nativeReceiptBody = z.strictObject({
  kind: z.literal("native"),
  verdict: nativeVerdictSchema,
  localRef: exactSdkReceiptRefSchema,
});
const outcome = z.enum(["succeeded", "failed", "cancelled", "unknown", "incomplete", "refused"]);
const receiptUsageEventSchema = z.enum([
  "app_boot",
  "revit_document_open",
  "revit_closing",
  "revit_process_exit",
  "revit_watch_failed",
  "provider_setup",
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
const receiptCountersSchema = z.strictObject({
  harness: z.enum(["claude", "codex"]).optional(),
  setupStatus: z
    .enum(["started", "skipped", "checked", "current", "installed", "updated", "retry", "failed"])
    .optional(),
  count: count.optional(),
  durationMs: milliseconds.optional(),
  elapsedMs: milliseconds.optional(),
  toolCount: count.optional(),
  status: z.number().int().min(100).max(599).optional(),
  outcome: outcome.optional(),
  faultCode: receiptFaultCodeSchema.optional(),
  op: receiptLabelSchema.optional(),
  originClass: z.enum(["human", "pea", "page", "external", "system"]).optional(),
  tsOnly: z.boolean().optional(),
  revitVersion: receiptLabelSchema.optional(),
  openDocumentCount: count.optional(),
  revitProcessSessionId: uuid.optional(),
  hostVersion: receiptLabelSchema.optional(),
  commandCode: receiptLabelSchema.optional(),
  palette: receiptLabelSchema.optional(),
  tab: receiptLabelSchema.optional(),
  itemKind: receiptLabelSchema.optional(),
  mode: receiptLabelSchema.optional(),
  readingKind: receiptLabelSchema.optional(),
  streamKind: receiptLabelSchema.optional(),
  routeCode: receiptLabelSchema.optional(),
  reasonCode: receiptReasonCodeSchema.optional(),
  phase: z
    .enum(["started", "finished", "failed", "available", "applying", "restarting"])
    .optional(),
  candidateVersion: receiptLabelSchema.optional(),
  /** The installed version an update replaced; the export owner validates it as a version. */
  fromVersion: receiptLabelSchema.optional(),
  /** An update's phase timings. Every field is a bounded whole-millisecond count, never text. */
  downloadMs: milliseconds.optional(),
  handoffWaitMs: milliseconds.optional(),
  installMs: milliseconds.optional(),
  packageVerificationMs: milliseconds.optional(),
  fileRemovalMs: milliseconds.optional(),
  fileCopyMs: milliseconds.optional(),
  hostStartMs: milliseconds.optional(),
  trayReadyMs: milliseconds.optional(),
  packageDigestMs: milliseconds.optional(),
  firstRunUnpackMs: milliseconds.optional(),
  revitBridgeWaitMs: milliseconds.optional(),
  documentReopenMs: milliseconds.optional(),
  lastRevitAddinReadyMs: milliseconds.optional(),
  downloadToHandoffMs: milliseconds.optional(),
  handoffToInstallMs: milliseconds.optional(),
  installWallMs: milliseconds.optional(),
  installResultToDoneMs: milliseconds.optional(),
  installValidateMs: milliseconds.optional(),
  processComponentsMs: milliseconds.optional(),
  handoffToHostReadyMs: milliseconds.optional(),
  journalSpanMs: milliseconds.optional(),
  standbyMs: milliseconds.optional(),
  outsideStandbyMs: milliseconds.optional(),
  updateDiagnostic: z.enum(["failed", "refused", "warning", "slow"]).optional(),
  updateOverBudget: z.boolean().optional(),
  failedHostStartMs: milliseconds.optional(),
  failedInstallMs: milliseconds.optional(),
  filesCopied: count.optional(),
  filesRemoved: count.optional(),
  installFinalizeMs: milliseconds.optional(),
  costFinalizeMs: milliseconds.optional(),
  writeRegistryMs: milliseconds.optional(),
  removeRegistryMs: milliseconds.optional(),
  /** Positive observation only. A connected process started after handoff, before the install result. */
  revitStartBeforeInstallResult: z.literal(true).optional(),
  /** Host boot: process start to the bound listener, the service claim, its attempts, and whether an update handoff preceded it. */
  bootToListenMs: milliseconds.optional(),
  claimMs: milliseconds.optional(),
  claimAttempts: z.number().int().positive().optional(),
  postUpdate: z.boolean().optional(),
  /** An update's first unfinished leg (an SDK-owned name) and that leg's exit code. */
  failedLeg: receiptLabelSchema.optional(),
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
  toolName: receiptLabelSchema.optional(),
  durationMs: milliseconds.optional(),
  isError: z.boolean().optional(),
  inputKeys: z.array(receiptLabelSchema).max(64).optional(),
  clientName: receiptLabelSchema.optional(),
  clientVersion: receiptLabelSchema.optional(),
  protocolVersion: receiptLabelSchema.optional(),
  serverName: receiptLabelSchema,
  serverVersion: receiptLabelSchema,
  serverBuild: receiptLabelSchema,
  faultCode: receiptFaultCodeSchema.optional(),
});
export const machineReadingLegSchema = z.enum([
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

const navigationReceiptSchema = z.strictObject({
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
  readingKind: receiptLabelSchema.optional(),
  readingLeg: machineReadingLegSchema.optional(),
  streamKind: receiptLabelSchema.optional(),
  routeCode: receiptLabelSchema.optional(),
  navigation: navigationReceiptSchema.optional(),
});
const usageReceipt = z.strictObject({
  kind: z.literal("usage"),
  event: receiptUsageEventSchema,
  counters: receiptCountersSchema,
});
/** Variants the SDK can publish directly. The durable envelope also accepts host-owned facts. */
export const nativeProducerBodies = {
  usage: usageReceipt,
  diagnostic: diagnosticReceipt,
  native: nativeReceiptBody,
};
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
  nativeProducerBodies.native,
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
  nativeProducerBodies.diagnostic,
  nativeProducerBodies.usage,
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
