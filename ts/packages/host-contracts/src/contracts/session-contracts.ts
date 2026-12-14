import { Schema } from "effect";
/** Snapshot marker: every listed openId is the SDK's id for that open lifetime. Absent = no join. */
export const DOCUMENT_IDENTITY_AUTHORITY = "sdk-open-v1" as const;
export const HOST_RPC_SDK_SESSION_HEADER = "x-pe-sdk-session" as const;
/** Private exact attachment identity; never an SDK name or selector language. */
export const HOST_RPC_BRIDGE_SESSION_HEADER = "x-pe-bridge-session-id" as const;
export const HOST_RPC_DOCUMENT_KEY_HEADER = "x-pe-document-key" as const;
// Caller attribution (queue-provenance §1): `<lane>:<name>[#<id>]`, e.g. `web:/schedule-grid`,
// `pea:chat#<threadId>`, `script:<runSlug>`. Lenient by design — missing reads as "unknown".
export const HOST_RPC_ORIGIN_HEADER = "x-pe-origin" as const;

const nullableString = Schema.optional(Schema.NullOr(Schema.String));

export const hostRuntimeAssemblyDataSchema = Schema.Struct({
  informationalVersion: nullableString,
  location: nullableString,
  moduleVersionId: Schema.String,
  name: Schema.String,
  version: nullableString,
});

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
