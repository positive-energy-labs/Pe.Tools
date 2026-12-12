/**
 * The two guards (ADR 0038 and ADR 0052): synchronize with central, overwrite or discard a person's model
 * state. Each is decided at the host's own door from who is calling
 * and what the document is, and answers "held" at once: nothing here waits on a person. They cover
 * Pea's own doors only; a shell command gets past them, so they catch mistakes, not adversaries.
 */
import {
  documentKeySchema,
  held,
  holdOrigin,
  type Caller,
  type GuardedAct,
} from "@pe/host-contracts/agent";
import type { HeldActionKind } from "@pe/host-core";
import { CommandRejected } from "@pe/host-internal/product";

/**
 * Whose act this is. Only a human caller is the person; Pea, a Page, an MCP device and a caller
 * with no identity are all held, so an identity that cannot be read fails held.
 */
export const guards = (caller: Caller) => caller.kind !== "human";
/** Both script doors overwrite caller evidence after admitting the transport caller. */
export const scriptCallerEvidence = (caller: Caller) => ({
  caller: guards(caller) ? "Agent" : "Person",
  holdOrigin: holdOrigin(caller),
});

/** What a door must know about a document to guard it; a fact that cannot be read counts against it. */
export type GuardedDocument = {
  key?: unknown;
  title?: string | null;
  isFamily?: unknown;
  stamp?: { isModified?: unknown } | null;
};
/** Guards 1 and 2 cover project documents only: a family document is never held (rule 3). */
const isProject = (doc: GuardedDocument) => doc.isFamily !== true;
const name = (doc: GuardedDocument | undefined) =>
  `project document '${doc?.title ?? "(unnamed)"}'`;

/** The door's answer for a held act: thrown from `bind`, so nothing is dispatched. */
const hold = (act: GuardedAct, doc: GuardedDocument | undefined, how: string, caller: Caller) =>
  new CommandRejected(
    held(act, name(doc), how, {
      documentKey: documentKeySchema.safeParse(doc?.key).data ?? null,
      origin: holdOrigin(caller),
    }),
  );

/**
 * Pure `@pe/host-core` `Bound.held` projection for save/synchronize guards (ADR 0038 / ADR 0052).
 * Returns null when the caller is allowed to proceed, or `{ kind, message }` to refuse at admission.
 */
export function heldActForSave(
  caller: Caller,
  to: "self" | "save-as" | "central",
  doc: GuardedDocument | undefined,
): { readonly kind: HeldActionKind; readonly message: string } | null {
  if (!guards(caller) || to === "save-as" || (doc && !isProject(doc))) return null;
  return to === "central"
    ? { kind: "synchronize", message: `${name(doc)}: The person presses Synchronize in Revit.` }
    : { kind: "discard", message: `${name(doc)}: The person presses Save in Revit.` };
}

/**
 * Pure `@pe/host-core` `Bound.held` projection for discard/close/stop/reset guards (ADR 0038 / ADR 0052).
 */
export function heldActForDiscard(
  caller: Caller,
  docs: readonly GuardedDocument[],
  verb: string,
): { readonly kind: HeldActionKind; readonly message: string } | null {
  if (!guards(caller)) return null;
  const unsaved = docs.find((doc) => isProject(doc) && doc.stamp?.isModified !== false);
  if (!unsaved) return null;
  return {
    kind: "discard",
    message: `${name(unsaved)}: It has unsaved changes that this ${verb} would discard or save over; the person saves or closes it in Revit, then the ${verb} can run.`,
  };
}

/**
 * Pea saving over a project document. `central` is guard 1, `self` is guard 2. A save-as writes a
 * new path and is not held; a document the census does not name is held.
 */
export function guardSave(
  caller: Caller,
  to: "self" | "save-as" | "central",
  doc: GuardedDocument | undefined,
): void {
  if (!guards(caller) || to === "save-as" || (doc && !isProject(doc))) return;
  throw to === "central"
    ? hold("synchronize", doc, "The person presses Synchronize in Revit.", caller)
    : hold("overwrite-or-discard", doc, "The person presses Save in Revit.", caller);
}

/**
 * Pea stopping, closing, resetting, restarting or cleaning up over unsaved changes on a project
 * document. `docs` are the documents the act closes; a stamp that is absent or not `isModified: false` is held.
 */
export function guardDiscard(caller: Caller, docs: readonly GuardedDocument[], verb: string): void {
  if (!guards(caller)) return;
  const unsaved = docs.find((doc) => isProject(doc) && doc.stamp?.isModified !== false);
  if (unsaved)
    throw hold(
      "overwrite-or-discard",
      unsaved,
      `It has unsaved changes that this ${verb} would discard or save over; the person saves or closes it in Revit, then the ${verb} can run.`,
      caller,
    );
}
