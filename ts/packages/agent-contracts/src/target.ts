import { sdkSessionSelectionSchema } from "./sdk-session.ts";
import { z } from "zod";
import { capabilityNeedsSchema } from "./capability-needs.ts";
import type { BridgeStateSnapshot } from "@pe/host-contracts/contracts";
import {
  documentKeySchema,
  documentActTargetSchema,
  openFenceSchema,
  type DocumentActTarget,
  type DocumentKey,
  type DocumentResolution,
  type OpenFence,
} from "./document-key.ts";

// The Pod read door imports this effect-free subpath; the key travels with the target contract.
export { documentKeySchema, type DocumentKey } from "./document-key.ts";

export const sameOpenFence = (a: OpenFence, b: OpenFence): boolean =>
  a.incarnationId === b.incarnationId && a.openId === b.openId && a.keyEpoch === b.keyEpoch;

type RosterIdentity = Pick<BridgeStateSnapshot["openDocuments"][number], "key" | "fence"> & {
  session?: string;
};
type Resolution<T> =
  | { readonly kind: "resolved"; readonly document: T }
  | Exclude<DocumentResolution, { kind: "resolved" }>;

/** Resolve an address against a complete roster cut. */
export function resolveDocumentKey<T extends RosterIdentity>(
  key: DocumentKey,
  roster: readonly T[],
  session?: string,
): Resolution<T> {
  const [document, duplicate] = roster.filter(
    (row) => row.key === key && (session === undefined || row.session === session),
  );
  if (!document) return { kind: "document-closed" };
  if (duplicate) return { kind: "ambiguous" };
  return { kind: "resolved", document };
}

/** Resolve an act against the same cut and require its exact lifetime and key epoch. */
export function resolveDocumentAct<T extends RosterIdentity>(
  target: DocumentActTarget & { session?: string },
  roster: readonly T[],
): Resolution<T> {
  const result = resolveDocumentKey(target.key, roster, target.session);
  if (result.kind !== "resolved") return result;
  const { fence } = result.document;
  return fence && sameOpenFence(fence, target.fence) ? result : { kind: "stale-fence" };
}

const documentAddressPattern =
  /^(?:[A-Za-z]:[\\/]|\\\\)|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A Revit document's cloud model GUID or absolute Windows path. */
export const addressSchema = z
  .string()
  .refine(
    (value) => documentAddressPattern.test(value),
    "an Address must be a cloud model GUID or absolute path",
  )
  .brand<"Address">();
export type Address = z.infer<typeof addressSchema>;

export const address = (value: string): Address => addressSchema.parse(value);

/** GUID case and Windows path case/separators do not distinguish documents. */
export const sameAddress = (a: Address, b: Address): boolean =>
  a.replaceAll("/", "\\").toLowerCase() === b.replaceAll("/", "\\").toLowerCase();

/**
 * The bridge session id a caller's `session` names: a bridge id as it is, else the one connected
 * attachment whose SDK id it is. An unknown or shared label is returned unchanged for the resolver to refuse.
 */
export function bridgeSessionFor(
  session: string,
  attachments: readonly {
    sessionId?: string | null;
    sdkSessionId?: string | null;
    connected: boolean;
  }[],
): string {
  if (attachments.some((attachment) => attachment.sessionId === session)) return session;
  const named = attachments.filter(
    (attachment) =>
      attachment.connected && attachment.sessionId && attachment.sdkSessionId === session,
  );
  return named.length === 1 ? named[0]!.sessionId! : session;
}

export const documentRequestSchema = z.strictObject({
  kind: z.literal("document"),
  key: documentKeySchema,
  session: z.string().min(1).optional(),
});
export type DocumentRequest = z.infer<typeof documentRequestSchema>;

/** `needs` comes from the host's capability record, never from untrusted call input.
 * A call override never rewrites thread scope or authored work. */
export const callTargetSchema = z.discriminatedUnion("needs", [
  z.strictObject({ needs: z.literal("nothing") }),
  z.strictObject({ needs: z.literal("session"), target: sdkSessionSelectionSchema.optional() }),
  z.strictObject({
    needs: capabilityNeedsSchema.exclude(["nothing", "session"]),
    target: documentRequestSchema.optional(),
  }),
]);
export type CallTarget = z.infer<typeof callTargetSchema>;

const exactIdentity = documentActTargetSchema.unwrap().shape;
// A roster row can report an address before it has published a fence.
const inventoryDocument = z.strictObject({
  openId: z.string().min(1),
  address: addressSchema.nullable(),
  kind: z.enum(["project", "family"]),
  key: documentKeySchema.nullable(),
  fence: openFenceSchema.nullable(),
});

// ADR 0060: an address is the key alone; an act carries the key and its exact open lifetime.
// A caller can constrain either to one bridge session.
const documentExecutionTarget = z.union([
  documentRequestSchema.extend(exactIdentity),
  documentRequestSchema,
]);

export const targetInventorySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("checking") }),
  z.strictObject({ kind: z.literal("failed"), message: z.string() }),
  z.strictObject({
    kind: z.literal("ready"),
    // Absence is authoritative only in a complete registry snapshot. A bridge outage keeps
    // the session here with checking/failed documents until process closure is confirmed.
    sessions: z.record(
      z.string().min(1),
      z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("checking") }),
        z.strictObject({ kind: z.literal("failed"), message: z.string() }),
        z.strictObject({
          kind: z.literal("ready"),
          // All open documents, including inactive, cloud and unsaved documents.
          values: z.array(inventoryDocument),
        }),
      ]),
    ),
  }),
]);
export type TargetInventory = z.infer<typeof targetInventorySchema>;

export const executionTargetSchema = z.union([
  z.strictObject({ kind: z.literal("host") }),
  z.strictObject({ kind: z.literal("sdk-session"), selection: sdkSessionSelectionSchema }),
  z.strictObject({ kind: z.literal("session"), session: z.string().min(1) }),
  documentExecutionTarget,
]);
export type ExecutionTarget = z.infer<typeof executionTargetSchema>;
export type DocumentExecutionTarget = Extract<ExecutionTarget, { kind: "document" }>;

/** Document reads accept a bare key or a document target and read by the key alone. */
export const documentReadTargetSchema = z.union([
  documentKeySchema,
  documentExecutionTarget.transform((target) => target.key),
]);

export type TargetResolution =
  | {
      kind: "resolved";
      target: ExecutionTarget;
    }
  | { kind: "checking" }
  | { kind: "failed"; message: string }
  | {
      kind: "choose";
      reason:
        | "missing"
        | "several-targets"
        | "session-gone"
        | "document-closed"
        | "wrong-document-kind"
        | "ambiguous";
    };

/** The caller names a document. Admission separately decides whether it may write. */
export function resolveCallTarget(
  call: Exclude<CallTarget, { needs: "session" }>,
  inventory: TargetInventory,
): TargetResolution {
  if (call.needs === "nothing") return { kind: "resolved", target: { kind: "host" } };
  const request = call.target;
  if (!request) return { kind: "choose", reason: "missing" };
  const result = resolveInventoryDocument(request.key, inventory, request.session);
  if (result.kind !== "resolved" || result.target.kind !== "document") return result;
  const document = locateInventoryDocument(request.key, inventory, request.session)?.doc;
  if (
    (call.needs === "family-document" && document?.kind !== "family") ||
    (call.needs === "project-document" && document?.kind !== "project")
  )
    return { kind: "choose", reason: "wrong-document-kind" };
  return result;
}

/** Every roster row that holds this key, with the session that reported it. */
const inventoryMatches = (key: DocumentKey, inventory: TargetInventory, named?: string) =>
  inventory.kind !== "ready"
    ? []
    : Object.entries(inventory.sessions).flatMap(([session, observation]) =>
        (named === undefined || session === named) && observation.kind === "ready"
          ? observation.values.filter((doc) => doc.key === key).map((doc) => ({ session, doc }))
          : [],
      );

/**
 * The one roster row a key names, with its session. Null when no row or more than one holds the
 * key: a duplicate is never settled by first match (ADR 0060).
 */
export function locateInventoryDocument(
  key: DocumentKey,
  inventory: TargetInventory,
  session?: string,
) {
  const matches = inventoryMatches(key, inventory, session);
  return matches.length === 1 ? matches[0]! : null;
}

/** Resolve a key across the full roster to an act on its one open lifetime. */
export function resolveInventoryDocument(
  key: DocumentKey,
  inventory: TargetInventory,
  session?: string,
): TargetResolution {
  if (inventory.kind !== "ready") return inventory;
  const matches = inventoryMatches(key, inventory, session);
  if (matches.length > 1) return { kind: "choose", reason: "ambiguous" };
  const observed =
    session === undefined
      ? Object.values(inventory.sessions)
      : [inventory.sessions[session]].filter((row) => row !== undefined);
  const unread = observed.find(
    (observation): observation is Exclude<typeof observation, { kind: "ready" }> =>
      observation.kind !== "ready",
  );
  if (unread) return unread;
  const match = matches[0];
  if (match && !match.doc.fence) return { kind: "checking" };
  return match?.doc.fence
    ? {
        kind: "resolved",
        target: {
          kind: "document",
          key,
          fence: match.doc.fence,
          ...(session === undefined ? {} : { session }),
        },
      }
    : { kind: "choose", reason: "document-closed" };
}

/** The stable key of a Target request; null is the empty key. */
export const targetKey = (target: DocumentRequest | null): string => target?.key ?? "";

/* ── Thread head: the documents a thread targets (ADR 0021) ──────────────────────────── */

/**
 * The host's admission record for a user document a human added to a thread (ADR 0017 rule 4,
 * ADR 0021 rule 5). It is a host invariant, not a user-facing noun: no clock, no renewal. The
 * document's authority ends when its lifetime closes or a human removes it from the targets.
 */
export const headAdmissionSchema = z.strictObject({
  lifetime: documentActTargetSchema,
  /** The head revision that added it; a re-add after removal is a new admission (fencing). */
  revision: z.number().int().nonnegative(),
  /** Host clock at the human PUT that added it. */
  at: z.iso.datetime(),
  via: z.enum(["local", "tailnet", "cli", "lan", "ssh"]),
  device: z.string().optional(),
  /** Authenticated tailnet login that added it; never supplied by the PUT body. */
  login: z.string().optional(),
});
export type HeadAdmission = z.infer<typeof headAdmissionSchema>;

export const headTargetSchema = z.strictObject({
  request: documentRequestSchema,
  label: z.string().max(300).optional(),
  admission: headAdmissionSchema.nullable(),
});
export type HeadTarget = z.infer<typeof headTargetSchema>;

/**
 * What a chat thread targets: a set of document requests plus the revision the host stamped on
 * it. A target is not an execution target; every call resolves it through `resolveCallTarget`
 * against the live inventory and never rewrites it.
 */
export const threadHeadSchema = z.object({
  targets: z.array(headTargetSchema),
  revision: z.number().int().nonnegative(),
});
export type ThreadHead = z.infer<typeof threadHeadSchema>;
export const emptyThreadHead: ThreadHead = { targets: [], revision: 0 };

/**
 * How a set of targets reads in one line: the one document's label, or a count when several. The
 * targeted document names are the visible consent (ADR 0021 rule 4); null when none is named.
 */
export const targetsLabel = (targets: readonly { label?: string | undefined }[]): string | null =>
  targets.length > 1 ? `${targets.length} documents` : (targets[0]?.label ?? null);

/** The document requests a thread targets, for `resolveCallTarget`. */
export const headRequests = (head: ThreadHead): DocumentRequest[] =>
  head.targets.map((target) => target.request);

/** `PUT /pe/scope/:thread`: the whole target set. The host keeps admissions it already holds. */
export const putTargetSchema = z.object({
  targets: z.array(
    z.strictObject({ request: documentRequestSchema, label: z.string().max(300).optional() }),
  ),
  expectedRevision: z.number().int().nonnegative(),
});
export type PutTarget = z.infer<typeof putTargetSchema>;

export const putTargetResultSchema = z.discriminatedUnion("why", [
  z.object({ ok: z.literal(true), why: z.literal("set"), head: threadHeadSchema }),
  /** Someone wrote first; `head` is current, re-read and decide again. */
  z.object({ ok: z.literal(false), why: z.literal("stale"), head: threadHeadSchema }),
]);
export type PutTargetResult = z.infer<typeof putTargetResultSchema>;
