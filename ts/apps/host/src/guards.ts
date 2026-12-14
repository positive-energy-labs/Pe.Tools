import { guardedActSchema, holdOriginSchema, type Caller } from "@pe/host-contracts/agent";
import { z } from "zod";
/**
 * The two guards (ADR 0038 and ADR 0052): synchronize with central, overwrite or discard a person's model
 * state. Each is decided at the host's own door from who is calling
 * and what the document is, and answers "held" at once: nothing here waits on a person. They cover
 * Pea's own doors only; a shell command gets past them, so they catch mistakes, not adversaries.
 */

import type { HeldActionKind } from "@pe/host-core";

type GuardedAct = z.infer<typeof guardedActSchema>;

const holdOrigin = (caller: Caller): z.infer<typeof holdOriginSchema> | null =>
  caller.kind === "pea" ? { threadId: caller.thread, runId: caller.run?.turn ?? null } : null;

const WHAT: Record<GuardedAct, string> = {
  synchronize: "Synchronizing with central",
  "overwrite-or-discard": "Overwriting or discarding the model's state",
};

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

/** Held act raised by `guardSave`/`guardDiscard`; commands map this onto `Bound.held` before dispatch. */
export class HeldActionError extends Error {
  constructor(
    readonly heldKind: HeldActionKind,
    message: string,
  ) {
    super(message);
  }
}

const hold = (act: GuardedAct, doc: GuardedDocument | undefined, how: string) =>
  new HeldActionError(
    act === "synchronize" ? "synchronize" : "discard",
    `Held, not done: ${WHAT[act]} is the person's act, and ${name(doc)} was not touched. ${how} The person has not been asked and has not said no: carry on with the rest of the work and tell them this is waiting on them.`,
  );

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
    ? hold("synchronize", doc, "The person presses Synchronize in Revit.")
    : hold("overwrite-or-discard", doc, "The person presses Save in Revit.");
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
    );
}
