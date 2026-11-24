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

export const sameOpenFence = (a: OpenFence, b: OpenFence): boolean =>
  a.incarnationId === b.incarnationId && a.openId === b.openId && a.keyEpoch === b.keyEpoch;

type RosterIdentity = Pick<BridgeStateSnapshot["openDocuments"][number], "key" | "fence">;
type Resolution<T> =
  | { readonly kind: "resolved"; readonly document: T }
  | Exclude<DocumentResolution, { kind: "resolved" }>;

/** Resolve an address against a complete roster cut. */
export function resolveDocumentKey<T extends RosterIdentity>(
  key: DocumentKey,
  roster: readonly T[],
): Resolution<T> {
  const [document, duplicate] = roster.filter((row) => row.key === key);
  if (!document) return { kind: "document-closed" };
  if (duplicate) return { kind: "ambiguous" };
  return { kind: "resolved", document };
}

/** Resolve an act against the same cut and require its exact lifetime and key epoch. */
export function resolveDocumentAct<T extends RosterIdentity>(
  target: DocumentActTarget,
  roster: readonly T[],
): Resolution<T> {
  const result = resolveDocumentKey(target.key, roster);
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

// The bridge identity already includes process incarnation. SDK labels are recovery choices,
// never execution identities. openId must be minted for each Document lifetime by Revit.
// Exception (bridgeSessionFor): results and the machine map print the SDK id (`pe.app-25`), and a
// caller copies it into `session`. The caller's label is mapped to the one connected bridge id at the
// tool boundary, so execution, admission and receipts still carry only the bridge id.
export const documentRefSchema = z.strictObject({
  session: z.string().min(1),
  openId: z.string().min(1),
});
export type DocumentRef = z.infer<typeof documentRefSchema>;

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
  fence: z.union([openFenceSchema, z.null(), z.undefined()]),
});

// An open reference on its own can request a read but carries no document act.
const absentIdentity = z.never().optional();
const documentExecution = { kind: z.literal("document"), ref: documentRefSchema };
const documentExecutionTarget = z.union([
  z.strictObject({ ...documentExecution, ...exactIdentity }),
  z.strictObject({ ...documentExecution, key: absentIdentity, fence: absentIdentity }),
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

/** Document reads accept either wire address and execute against one canonical DocumentRef. */
export const documentReadTargetSchema = z.union([
  documentRefSchema,
  executionTargetSchema.options[3].transform((target) => target.ref),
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

/**
 * Callers retain the request for recovery; this function never chooses another session. An
 * explicit call target wins; with none, a thread with exactly one target uses it and a thread with
 * several refuses (`several-targets`): a write names one. Whether the call may write the resolved
 * document is admission's question (`admitCrossing`), not this one's.
 */
export function resolveCallTarget(
  call: Exclude<CallTarget, { needs: "session" }>,
  targets: readonly DocumentRequest[],
  inventory: TargetInventory,
): TargetResolution {
  if (call.needs === "nothing") return { kind: "resolved", target: { kind: "host" } };
  if (!call.target && targets.length > 1) return { kind: "choose", reason: "several-targets" };
  const request = call.target ?? targets[0];
  if (!request) return { kind: "choose", reason: "missing" };
  const result = resolveInventoryDocument(request.key, inventory);
  if (result.kind !== "resolved" || result.target.kind !== "document") return result;
  const row = inventory.kind === "ready" ? inventory.sessions[result.target.ref.session] : null;
  const document = row?.kind === "ready" ? row.values.find((doc) => doc.key === request.key) : null;
  if (
    (call.needs === "family-document" && document?.kind !== "family") ||
    (call.needs === "project-document" && document?.kind !== "project")
  )
    return { kind: "choose", reason: "wrong-document-kind" };
  return result;
}

/** Resolve a URL key across the full roster. The reference only selects the exact native open. */
export function resolveInventoryDocument(
  key: DocumentKey,
  inventory: TargetInventory,
): TargetResolution {
  if (inventory.kind !== "ready") return inventory;
  const sessions = Object.entries(inventory.sessions);
  const matches = sessions.flatMap(([session, observation]) =>
    observation.kind === "ready"
      ? observation.values.filter((doc) => doc.key === key).map((doc) => ({ session, doc }))
      : [],
  );
  if (matches.length > 1) return { kind: "choose", reason: "ambiguous" };
  const unread = sessions.find(([, observation]) => observation.kind !== "ready")?.[1];
  if (unread && unread.kind !== "ready") return unread;
  const match = matches[0];
  if (match && !match.doc.fence) return { kind: "checking" };
  return match?.doc.fence
    ? {
        kind: "resolved",
        target: {
          kind: "document",
          key,
          ref: { session: match.session, openId: match.doc.openId },
          fence: match.doc.fence,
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
  lifetime: documentRefSchema,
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
