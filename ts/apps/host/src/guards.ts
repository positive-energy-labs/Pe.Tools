import { guardedActSchema, holdOriginSchema, type Caller } from "@pe/host-contracts/agent";
import { z } from "zod";

import type { HeldActionKind } from "@pe/host-core";

type GuardedAct = z.infer<typeof guardedActSchema>;

const holdOrigin = (caller: Caller): z.infer<typeof holdOriginSchema> | null =>
  caller.kind === "pea" ? { threadId: caller.thread, runId: caller.run?.turn ?? null } : null;

const WHAT: Record<GuardedAct, string> = {
  synchronize: "Synchronizing with central",
  "overwrite-or-discard": "Overwriting or discarding the model's state",
};

export const guards = (caller: Caller) => caller.kind !== "human";
export const scriptCallerEvidence = (caller: Caller) => ({
  caller: guards(caller) ? "Agent" : "Person",
  holdOrigin: holdOrigin(caller),
});

export type GuardedDocument = {
  key?: unknown;
  title?: string | null;
  isFamily?: unknown;
  stamp?: { isModified?: unknown } | null;
};
const isProject = (doc: GuardedDocument) => doc.isFamily !== true;
const name = (doc: GuardedDocument | undefined) =>
  `project document '${doc?.title ?? "(unnamed)"}'`;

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
