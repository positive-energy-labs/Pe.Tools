import { z } from "zod";
import { OpVerdictValues } from "../sdk-contract.ts";
import { actionReceiptSchema, nativeProcessSchema } from "./action-receipts.ts";
import { documentActTargetSchema, documentKeySchema } from "./document-key.ts";

import { callerRunRefSchema, identityRefusalCodes, refusalCodes } from "./caller.ts";
import { routeKeys } from "./route-address.ts";
import { shellRefusalCodes } from "./shell-state.ts";
import { everyRefusalCode } from "./refusal.ts";

const uuid = z.uuid();
export const receiptLabelSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/);
export const receiptProcessSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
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
  "claim.refused",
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
const nativeVerdictSchema = z.enum([...OpVerdictValues, "ok", "refused", "missing", "unknown"]);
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
const receiptCountersSchema = z.strictObject({
  harness: z.enum(["claude", "codex"]).optional(),
  setupStatus: z
    .enum([
      "started",
      "skipped",
      "checked",
      "current",
      "installed",
      "updated",
      "retry",
      "blocked",
      "failed",
    ])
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
  revitProcessSessionId: receiptProcessSchema.optional(),
  hostVersion: receiptLabelSchema.optional(),
  commandCode: receiptLabelSchema.optional(),
  palette: receiptLabelSchema.optional(),
  tab: receiptLabelSchema.optional(),
  itemKind: receiptLabelSchema.optional(),
  mode: receiptLabelSchema.optional(),
  readingKind: receiptLabelSchema.optional(),
  streamKind: receiptLabelSchema.optional(),
  routeCode: receiptLabelSchema.optional(),
  reasonCode: z.enum(everyRefusalCode).optional(),
  phase: z
    .enum(["started", "finished", "failed", "available", "applying", "restarting"])
    .optional(),
  candidateVersion: receiptLabelSchema.optional(),
  fromVersion: receiptLabelSchema.optional(),
  bootToListenMs: milliseconds.optional(),
  claimMs: milliseconds.optional(),
  claimAttempts: z.number().int().positive().optional(),
  postUpdate: z.boolean().optional(),
  failedLeg: receiptLabelSchema.optional(),
  exitCode: z.number().int().optional(),
  producer: receiptComponentSchema.optional(),
});
export const safeMcpMetadataSchema = z.strictObject({
  sessionId: uuid.optional(),
  source: z.literal("server"),
  toolName: receiptLabelSchema.optional(),
  durationMs: milliseconds.optional(),
  isError: z.boolean().optional(),
  capabilityKey: z
    .string()
    .max(160)
    .regex(
      /^(?:op|route|skill|page|script|member|pod|revit|doc|recent|cs|ts|run):[a-zA-Z0-9@/._#-]*$/,
    )
    .optional(),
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
export const nativeProducerBodies = {
  usage: usageReceipt,
  diagnostic: diagnosticReceipt,
  native: nativeReceiptBody,
};
const tokenList = (re: RegExp, max = 128) => z.array(z.string().max(max).regex(re)).max(64);
export const canonicalSymbolSchema = z
  .string()
  .max(160)
  .regex(
    /^(?:cs:Pe(?:\.[A-Za-z_][A-Za-z0-9_]*){1,12}|ts:@(?:pe|positive-energy)\/[a-z0-9-]+(?:\/[a-z0-9-]+)*(?:#[A-Za-z_$][A-Za-z0-9_$]*)?)$/,
  );
export const runReceiptBodySchema = z.strictObject({
  kind: z.literal("run"),
  runId: uuid,
  rootRunId: uuid,
  parentRunId: uuid.optional(),
  language: z.enum(["ts", "cs"]),
  mode: z.enum(["read", "preview", "commit"]),
  verdict: z.enum(["ok", "refused", "failed", "cancelled", "timed_out", "unknown"]),
  effectiveTier: z.enum(["stable", "experimental", "hidden"]),
  referencedSymbols: z.array(canonicalSymbolSchema).max(64),
  invokedCalls: tokenList(/^(?:host\.)?[a-zA-Z][a-zA-Z0-9._-]{0,127}$/),
  imports: tokenList(/^@(?:pe|positive-energy)\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/),
  rawRevit: tokenList(/^revit-api:[A-Za-z_][A-Za-z0-9_.]*(?:#[A-Za-z_][A-Za-z0-9_]*)?$/),
  experimentalDiagnostics: tokenList(/^PE_(?:ALPHA|BETA)_[A-Z0-9_]{1,64}$/, 80),
  failureClass: z
    .enum([
      "script",
      "revit",
      "worker_exit",
      "cancelled",
      "timed_out",
      "interrupted",
      "refused",
      "compile",
      "tx_leak",
      "irreversible_blocked",
      "preview_refused",
      "unknown",
    ])
    .optional(),
  durationMs: milliseconds,
  member: canonicalSymbolSchema.optional(),
  childRunIds: tokenList(/^[0-9a-f-]{36}(?::\d{1,6})?$/i, 48),
  originClass: z.enum(["human", "pea", "page", "external", "system"]),
});

export const receiptBodySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("action"), value: actionReceiptSchema }),
  runReceiptBodySchema,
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
