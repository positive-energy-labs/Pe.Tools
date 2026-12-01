// Hand-authored wire contract. Keep aligned with Pe.Shared.HostContracts.Bridge (C#) — the codegen that
// once produced this file is deleted; changes here are ordinary code review, not regeneration.

import { Effect, Schema } from "effect";
import type { SessionObservation } from "../vendor/generated/pe-revit-contract.ts";
import type { HostLane } from "../service-identity.ts";

// 58: host.ops.catalog answers { hostContractVersion, keys }; the generated catalog owns every row.
export const HOST_CONTRACT_VERSION = 58 as const;
// 28: registration also attests the exact Host operation contract.
export const BRIDGE_CONTRACT_VERSION = 28 as const;
/** Snapshot marker: every listed openId is the SDK's id for that open lifetime. Absent = no join. */
export const DOCUMENT_IDENTITY_AUTHORITY = "sdk-open-v1" as const;
export type DocumentIdentityAuthority = typeof DOCUMENT_IDENTITY_AUTHORITY;
export const BRIDGE_PATH = "/api/bridge" as const;
export const HOST_RPC_SDK_SESSION_HEADER = "x-pe-sdk-session" as const;
/** Private exact attachment identity; never an SDK name or selector language. */
export const HOST_RPC_BRIDGE_SESSION_HEADER = "x-pe-bridge-session-id" as const;
export const HOST_RPC_DOCUMENT_KEY_HEADER = "x-pe-document-key" as const;

/** Same process incarnation across bridge reconnects and SDK census observations. */
export async function computeBridgeSessionId(registration: {
  readonly processId: number;
  readonly processStartUtcUnixMs?: number | null;
}): Promise<string | null> {
  const start = registration.processStartUtcUnixMs;
  if (typeof start !== "number" || !Number.isFinite(start) || start <= 0) return null;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${registration.processId}:${start}`),
  );
  return `session-${Array.from(new Uint8Array(digest).slice(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
// Caller attribution (queue-provenance §1): `<lane>:<name>[#<id>]`, e.g. `web:/schedule-grid`,
// `pea:chat#<threadId>`, `script:<runSlug>`. Lenient by design — missing reads as "unknown".
export const HOST_RPC_ORIGIN_HEADER = "x-pe-origin" as const;

const nullableString = Schema.optional(Schema.NullOr(Schema.String));

// SDK census disclosure only. An observed process can be adopted by an SDK mutation.
export type Custody = SessionObservation extends infer Observation
  ? Observation extends { readonly case: "observed-active" }
    ? "observed"
    : "controlled"
  : never;
// Host/UI lane. The SDK calls the source payload `checkout`; only presentation calls it `dev`.
export type Lane = HostLane;

export const hostRuntimeAssemblyDataSchema = Schema.Struct({
  informationalVersion: nullableString,
  location: nullableString,
  moduleVersionId: Schema.String,
  name: Schema.String,
  version: nullableString,
});
export type HostRuntimeAssemblyData = Schema.Schema.Type<typeof hostRuntimeAssemblyDataSchema>;

export const performanceMetricsSchema = Schema.Struct({
  requestBytes: Schema.Number,
  responseBytes: Schema.Number,
  revitExecutionMs: Schema.Number,
  roundTripMs: Schema.Number,
  serializationMs: Schema.Number,
});
export type PerformanceMetrics = Schema.Schema.Type<typeof performanceMetricsSchema>;

export const validationIssueSchema = Schema.Struct({
  code: Schema.String,
  instancePath: Schema.String,
  message: Schema.String,
  schemaPath: nullableString,
  severity: Schema.String,
  suggestion: nullableString,
});
export type ValidationIssue = Schema.Schema.Type<typeof validationIssueSchema>;

export const bridgeEventSchema = Schema.Struct({
  eventName: Schema.String,
  payloadJson: Schema.String,
});
export type BridgeEvent = Schema.Schema.Type<typeof bridgeEventSchema>;

export const bridgeRegistrationAckSchema = Schema.Struct({
  accepted: Schema.Boolean,
  errorMessage: nullableString,
  // Broker-assigned session id (hash(pid + processStartUtc) when identity was reported,
  // bridge-${uuid} fallback otherwise). The client learns its own name from the ack.
  sessionId: nullableString,
});
export type BridgeRegistrationAck = Schema.Schema.Type<typeof bridgeRegistrationAckSchema>;

/** `openId` is the SDK bridge's open-lifetime id when the snapshot carries `documentIdentity`.
 * `address` is null until the document is saved (detached, new, or an EditFamily family). */
const bridgeOpenFenceSchema = Schema.Struct({
  incarnationId: Schema.String,
  openId: Schema.String,
  keyEpoch: Schema.Int,
});

export const bridgeDocumentLineageEventSchema = Schema.Struct({
  lineageId: Schema.String,
  seq: Schema.Int,
  incarnationId: Schema.String,
  kind: Schema.Literals(["save-as", "detach", "clone"]),
  fromKey: Schema.String,
  toKey: Schema.String,
  fromFence: Schema.NullOr(bridgeOpenFenceSchema),
  toFence: Schema.NullOr(bridgeOpenFenceSchema),
});

export const bridgeDocumentSnapshotSchema = Schema.Struct({
  openId: Schema.String,
  key: nullableString,
  fence: Schema.optional(Schema.NullOr(bridgeOpenFenceSchema)),
  kind: Schema.optional(Schema.NullOr(Schema.Literals(["project", "family"]))),
  persistence: Schema.optional(
    Schema.NullOr(Schema.Literals(["cloud", "local-workshared", "local", "unsaved"])),
  ),
  path: nullableString,
  centralPath: nullableString,
  window: Schema.optional(Schema.NullOr(Schema.Literals(["windowed", "headless"]))),
  isModified: Schema.optional(Schema.NullOr(Schema.Boolean)),
  changeRevision: Schema.optional(Schema.NullOr(Schema.Int)),
  title: Schema.String,
  address: nullableString,
  isFamilyDocument: Schema.Boolean,
  isActive: Schema.Boolean,
  // `data.path` of the document's project-home blob (homes freeze shape 4): the pointer a
  // target-scoped call resolves its project home from. Null for families and unbound models.
  projectHome: Schema.NullOr(Schema.String),
});

export const bridgeStateSnapshotSchema = Schema.Struct({
  activeDocumentCloudModelGuid: nullableString,
  activeDocumentCloudModelUrn: nullableString,
  activeDocumentCloudProjectGuid: nullableString,
  activeDocumentIsFamilyDocument: Schema.Boolean,
  activeDocumentIsModelInCloud: Schema.Boolean,
  activeDocumentIsWorkshared: Schema.Boolean,
  activeDocumentKey: nullableString,
  activeDocumentObservedAtUnixMs: Schema.Number,
  activeDocumentPath: nullableString,
  activeDocumentTitle: nullableString,
  // DOCUMENT_IDENTITY_AUTHORITY only when the payload attested every openId; anything else is no join.
  documentIdentity: nullableString,
  documentLineage: Schema.optional(Schema.NullOr(Schema.Array(bridgeDocumentLineageEventSchema))),
  hasActiveDocument: Schema.Boolean,
  openDocuments: Schema.Array(bridgeDocumentSnapshotSchema),
  revitVersion: Schema.String,
  runtimeAssemblies: Schema.Array(hostRuntimeAssemblyDataSchema),
  runtimeFramework: Schema.String,
  sharedParametersFilename: nullableString,
});
export type BridgeStateSnapshot = Schema.Schema.Type<typeof bridgeStateSnapshotSchema>;

// Session = one Revit process incarnation; connection = one WS attachment to it. The identity
// tuple is pid + processStartUtcUnixMs (the broker hashes it into the session id); lane/
// sdkSessionId/buildStamp/sessionDescriptorPath are selectors and observed metadata, never identity.
//
// `sdkSessionId` is the id `pe-revit session status` prints for this session (SessionRow.id). The
// name is QUALIFIED because `sessionId` on this wire already means the BROKER's hash. It replaced
// `sandboxId` at SDK beta.121 — a wire rename, not an additive optional, and the version gate is
// exact-match, so BRIDGE_CONTRACT_VERSION went 19 -> 20 with it.
// `lane` is the SDK's: `dev` | `installed`, payload SOURCE only.
/** Native evidence (additive; bridge version stays 25):
 * Terminal frames carry `terminal: {requestId, outcome, startedAtUnixMs, completedAtUnixMs, receiptId?}`.
 * requestId is EXACTLY the bridge Request.requestId, never a derived or receipt-only id.
 * One terminal is created after an AbandonedStillRunning/TimedOut request really finishes.
 * Duplicates are legal on reconnect: consumers settle once and ignore duplicates by requestId.
 * Registration.inFlight tags requests and pending terminals with processId + processStartUtcUnixMs,
 * captured together from one process handle. Re-adopt only for that exact incarnation.
 * Missing inFlight means old bytes, NOT native idle evidence. requests are Running,
 * AbandonedStillRunning or TimedOut; terminals are replayed as Terminal frames after registration.
 * Successful socket writes retire pending terminals; failed writes survive connection replacement.
 * Existing validation issue code/instancePath semantics are unchanged.
 */
export const bridgeTerminalSchema = Schema.Struct({
  requestId: Schema.String,
  outcome: Schema.Literals(["Succeeded", "Failed", "Cancelled"]),
  startedAtUnixMs: Schema.Number,
  completedAtUnixMs: Schema.Number,
  receiptId: nullableString,
  /** What the finished call did, restore outcome included. Decode with agent-contracts `touchedSchema`. */
  touched: Schema.optional(Schema.NullOr(Schema.Unknown)),
});
export type BridgeTerminal = Schema.Schema.Type<typeof bridgeTerminalSchema>;
export const bridgeInFlightRequestSchema = Schema.Struct({
  requestId: Schema.String,
  state: Schema.Literals(["Running", "AbandonedStillRunning", "TimedOut"]),
  startedAtUnixMs: Schema.Number,
});
export const bridgeInFlightSnapshotSchema = Schema.Struct({
  processId: Schema.Number,
  processStartUtcUnixMs: Schema.Number,
  requests: Schema.optional(Schema.Array(bridgeInFlightRequestSchema)).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed([])),
  ),
  terminals: Schema.optional(Schema.Array(bridgeTerminalSchema)).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed([])),
  ),
});
export type BridgeInFlightSnapshot = Schema.Schema.Type<typeof bridgeInFlightSnapshotSchema>;

export const bridgeRegistrationRequestSchema = Schema.Struct({
  inFlight: Schema.optional(Schema.NullOr(bridgeInFlightSnapshotSchema)).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(null)),
  ),
  buildStamp: nullableString,
  contractVersion: Schema.Number,
  // Missing on older registration frames; admission returns a named refusal.
  hostContractVersion: Schema.optional(Schema.Number),
  lane: nullableString,
  sourceRoot: nullableString,
  installedRoot: nullableString,
  serviceName: nullableString,
  processId: Schema.Number,
  processStartUtcUnixMs: Schema.optional(Schema.NullOr(Schema.Number)),
  sdkSessionId: nullableString,
  sessionDescriptorPath: nullableString,
  state: bridgeStateSnapshotSchema,
});
export type BridgeRegistrationRequest = Schema.Schema.Type<typeof bridgeRegistrationRequestSchema>;

export const bridgeRequestSchema = Schema.Struct({
  derivedCommand: nullableString,
  operationKey: Schema.String,
  payloadJson: Schema.String,
  requestId: Schema.String,
  targetDocumentKey: nullableString,
  targetDocumentFence: Schema.optional(Schema.NullOr(bridgeOpenFenceSchema)),
});
export type BridgeRequest = Schema.Schema.Type<typeof bridgeRequestSchema>;

export const bridgeResponseSchema = Schema.Struct({
  resolvedDocumentKey: Schema.NullOr(Schema.String),
  resolvedFence: Schema.NullOr(bridgeOpenFenceSchema),
  errorMessage: nullableString,
  issues: Schema.optional(Schema.NullOr(Schema.Array(validationIssueSchema))),
  metrics: performanceMetricsSchema,
  ok: Schema.Boolean,
  payloadJson: nullableString,
  /** The response's evidence, apart from the payload; absent when its type declares none. */
  evidenceJson: nullableString,
  /** Decode with agent-contracts `touchedSchema`. Absent is unknown, never none. */
  touched: Schema.optional(Schema.NullOr(Schema.Unknown)),
  requestId: Schema.String,
  statusCode: Schema.optional(Schema.NullOr(Schema.Number)),
});
export type BridgeResponse = Schema.Schema.Type<typeof bridgeResponseSchema>;

export const bridgeStateSyncSchema = Schema.Struct({
  state: bridgeStateSnapshotSchema,
});
export type BridgeStateSync = Schema.Schema.Type<typeof bridgeStateSyncSchema>;

export const bridgeFrameSchema = Schema.Struct({
  terminal: Schema.optional(Schema.NullOr(bridgeTerminalSchema)),
  disconnectReason: nullableString,
  event: Schema.optional(Schema.NullOr(bridgeEventSchema)),
  kind: Schema.Literals([
    "Registration",
    "RegistrationAck",
    "StateSync",
    "Request",
    "Response",
    "Event",
    "Disconnect",
    "Terminal",
  ]),
  registration: Schema.optional(Schema.NullOr(bridgeRegistrationRequestSchema)),
  registrationAck: Schema.optional(Schema.NullOr(bridgeRegistrationAckSchema)),
  request: Schema.optional(Schema.NullOr(bridgeRequestSchema)),
  response: Schema.optional(Schema.NullOr(bridgeResponseSchema)),
  stateSync: Schema.optional(Schema.NullOr(bridgeStateSyncSchema)),
});
export type BridgeFrame = Schema.Schema.Type<typeof bridgeFrameSchema>;
