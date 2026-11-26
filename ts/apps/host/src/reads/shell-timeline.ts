import {
  SHELL_TIMELINE_LIMIT,
  SHELL_TIMELINE_READ,
  shellTimelineActor,
  shellTimelineArgsSchema,
  shellTimelineSchema,
  documentKeySchema,
  workKey,
  type ActionReceipt,
  type DocumentKey,
  type HostLogEntry,
  type ShellTimeline,
  type ShellTimelineActor,
  type ShellTimelineEvent,
  type WorkWriteAck,
} from "@pe/agent-contracts";
import { leaf, read } from "@pe/host-internal/read-graph";
import { z } from "zod";
import { receiptHold } from "../runs.ts";

export const shellTimelineInput = leaf(
  "shell-timeline",
  shellTimelineArgsSchema,
  shellTimelineSchema,
  false,
);
export const shellTimelineRead = read(SHELL_TIMELINE_READ, {
  input: shellTimelineArgsSchema,
  output: shellTimelineSchema,
  run: (ctx, args) => ctx.read(shellTimelineInput, args),
});

const threadMarks = new Map<
  Extract<HostLogEntry["event"], { kind: "thread" }>["event"]["kind"],
  readonly [ShellTimelineEvent["kind"], string]
>([
  ["prompt", ["pea-prompt", "Prompt delivered"]],
  ["starting", ["pea-start", "Harness starting"]],
  ["waiting", ["pea-wait", "Waiting for the harness"]],
  ["turn_end", ["pea-end", "Turn ended"]],
  ["error", ["pea-error", "Turn failed"]],
  ["cancel_requested", ["pea-cancel", "Turn cancellation requested"]],
]);

const savedDocument = z.object({
  state: z.literal("ok"),
  key: z.literal("doc.save"),
  document: z.object({ key: documentKeySchema }),
});

function receiptMatchesDocument(
  action: ActionReceipt,
  document: DocumentKey,
  { heldRefusal, resultHeld }: ReturnType<typeof receiptHold>,
) {
  return (
    (action.target.kind === "document" && action.target.key === document) ||
    heldRefusal?.identity.documentKey === document ||
    resultHeld?.heldDetails?.documents.some(({ documentKey }) => documentKey === document) ||
    // The SDK session target does not include a document key. A committed save reply does.
    (action.target.kind === "sdk-session" &&
      action.key === "instances.save" &&
      action.steps.some(
        (step) =>
          step.kind === "native" &&
          step.transport === "sdk" &&
          step.state === "succeeded" &&
          savedDocument.safeParse(step.result).data?.document.key === document,
      ))
  );
}

/** Only facts this read projects can refresh it. A scoped prompt may affect that document alone. */
export function shellTimelineLogFact(
  { event }: HostLogEntry,
  document: DocumentKey | null = null,
): boolean {
  if (event.kind === "thread") {
    if (event.event.kind === "prompt")
      return (
        event.event.targets?.some(({ request }) => !document || request.key === document) ?? false
      );
    return threadMarks.has(event.event.kind);
  }
  if (event.kind === "receipt" && event.receipt.body.kind === "action") {
    if (!document) return true;
    const action = event.receipt.body.value;
    return !!receiptMatchesDocument(action, document, receiptHold(action));
  }
  return (
    event.kind === "document-lifecycle" &&
    (!document || event.document === document || event.next === document)
  );
}

export function projectShellTimeline(
  document: DocumentKey,
  writes: readonly WorkWriteAck[],
  entries: readonly HostLogEntry[],
): ShellTimeline {
  const scope = { document };
  const events: ShellTimelineEvent[] = [];
  for (const ack of writes) {
    if (
      ack.kind === "publish" ||
      ack.key.binding !== "document" ||
      ack.eventScope?.document !== document
    )
      continue;
    const path = ack.patches[0]?.path.join(".");
    const restore = ack.kind === "restore";
    events.push({
      kind: restore ? "work-restore" : "work-edit",
      lane: "work",
      scope,
      source: {
        owner: "work",
        id: workKey({ ...ack.key, target: document }),
        revision: ack.revision,
      },
      at: ack.at,
      actor: ack.actor,
      label: restore ? "Restore Work" : (ack.label ?? (path ? `Edit ${path}` : "Edit Work")),
      detail: ack.restoreOf === undefined ? null : `Restored revision ${ack.restoreOf}`,
      target: { kind: "work", work: ack.key, revision: ack.revision },
    });
  }
  const turns = new Map<string, ShellTimelineActor>();
  const runPhases = new Map<string, ShellTimelineEvent["kind"]>();
  for (const entry of entries) {
    const { event } = entry;
    if (event.kind === "thread") {
      const { thread, event: fact } = event;
      if (!("turnId" in fact) || !fact.turnId) continue;
      const turn = JSON.stringify([thread, fact.turnId]);
      if (fact.kind === "prompt" && fact.targets?.some(({ request }) => request.key === document))
        turns.set(turn, fact.runActor);
      const mark = threadMarks.get(fact.kind);
      const runActor = turns.get(turn);
      if (!runActor || !mark) continue;
      const [kind, label] = mark;
      events.push({
        kind,
        label,
        lane: "pea",
        scope,
        source: { owner: "thread", id: thread, revision: fact.seq },
        at: Date.parse(fact.at),
        actor:
          fact.kind === "cancel_requested"
            ? shellTimelineActor(fact.by)
            : fact.kind === "prompt"
              ? fact.actor
              : runActor,
        detail: fact.kind === "turn_end" ? fact.stopReason : null,
        target: { kind: "thread", thread },
      });
      if (fact.kind === "turn_end") turns.delete(turn);
    } else if (event.kind === "receipt" && event.receipt.body.kind === "action") {
      const { receipt } = event;
      const action = event.receipt.body.value;
      const hold = receiptHold(action);
      if (!receiptMatchesDocument(action, document, hold)) continue;
      const { heldRefusal, resultHeld } = hold;
      const previous = runPhases.get(action.id);
      const kind =
        heldRefusal || resultHeld
          ? "run-held"
          : action.state === "running"
            ? previous === "run-held" || previous === "run-incomplete" || previous === "run-resumed"
              ? "run-resumed"
              : "run-start"
            : action.state === "succeeded"
              ? "run-succeeded"
              : action.state === "cancelled"
                ? "run-cancelled"
                : action.state === "incomplete"
                  ? "run-incomplete"
                  : action.state === "unknown"
                    ? "run-unknown"
                    : "run-failed";
      if (kind === previous) continue;
      runPhases.set(action.id, kind);
      events.push({
        kind,
        lane: "machine",
        scope,
        source: { owner: "receipt", id: action.id, revision: receipt.revision },
        at: Date.parse(receipt.at),
        actor: shellTimelineActor(action.caller),
        label: action.key,
        detail: heldRefusal?.message ?? resultHeld?.held ?? action.outcome?.reason ?? null,
        target: { kind: "run", id: action.id },
      });
    } else if (event.kind === "document-lifecycle" && event.document === document) {
      events.push({
        kind: event.action,
        lane: "machine",
        scope,
        source: { owner: "machine", id: event.lifetime, revision: entry.id },
        at: Date.parse(entry.at),
        actor: null,
        detail: null,
        label:
          event.action === "document-opened"
            ? "Document entered inventory"
            : event.action === "document-closed"
              ? "Document left inventory"
              : "Document moved",
        target: event.next ? { kind: "document", document: event.next } : null,
      });
    }
  }

  // Owner replay order breaks equal timestamps, including distinct revisions of the same item.
  return { events: events.sort((left, right) => left.at - right.at).slice(-SHELL_TIMELINE_LIMIT) };
}
