import { Schema } from "effect";
import type { SessionObservation } from "../sdk-contract.ts";
import type { HostLane } from "../service-identity.ts";

// 58: host.ops.catalog answers { hostContractVersion, keys }; the generated catalog owns every row.
export const HOST_CONTRACT_VERSION = 58 as const;
/** Snapshot marker: every listed openId is the SDK's id for that open lifetime. Absent = no join. */
export const DOCUMENT_IDENTITY_AUTHORITY = "sdk-open-v1" as const;
export type DocumentIdentityAuthority = typeof DOCUMENT_IDENTITY_AUTHORITY;
export const HOST_RPC_SDK_SESSION_HEADER = "x-pe-sdk-session" as const;
/** Private exact attachment identity; never an SDK name or selector language. */
export const HOST_RPC_BRIDGE_SESSION_HEADER = "x-pe-bridge-session-id" as const;
export const HOST_RPC_DOCUMENT_KEY_HEADER = "x-pe-document-key" as const;
// Caller attribution (queue-provenance §1): `<lane>:<name>[#<id>]`, e.g. `web:/schedule-grid`,
// `pea:chat#<threadId>`, `script:<runSlug>`. Lenient by design — missing reads as "unknown".
export const HOST_RPC_ORIGIN_HEADER = "x-pe-origin" as const;

/** Same process incarnation across SDK census observations and native receipts. */
export async function computeBridgeSessionId(identity: {
  readonly processId: number;
  readonly processStartUtcUnixMs?: number | null;
}): Promise<string | null> {
  const start = identity.processStartUtcUnixMs;
  if (typeof start !== "number" || !Number.isFinite(start) || start <= 0) return null;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${identity.processId}:${start}`),
  );
  return `session-${Array.from(new Uint8Array(digest).slice(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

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

export const validationIssueSchema = Schema.Struct({
  code: Schema.String,
  instancePath: Schema.String,
  message: Schema.String,
  schemaPath: nullableString,
  severity: Schema.String,
  suggestion: nullableString,
});
export type ValidationIssue = Schema.Schema.Type<typeof validationIssueSchema>;

const openFenceSchema = Schema.Struct({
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
  fromFence: Schema.NullOr(openFenceSchema),
  toFence: Schema.NullOr(openFenceSchema),
});

/** `openId` is the SDK bridge's open-lifetime id when the snapshot carries `documentIdentity`.
 * `address` is null until the document is saved (detached, new, or an EditFamily family). */
export const bridgeDocumentSnapshotSchema = Schema.Struct({
  openId: Schema.String,
  key: nullableString,
  fence: Schema.NullOr(openFenceSchema),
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
