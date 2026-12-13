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
  type HostFactEntry,
  type RunRef,
  type ShellTimeline,
  type ShellTimelineEvent,
  type WorkWriteAck,
} from "@pe/host-contracts/agent";
import { isActiveRun, type RunPhase } from "@pe/host-contracts/agent/pea-session";
import { feedDep } from "@pe/host-contracts/agent/feed";
import { defineRead, recordFeedDeps } from "@pe/host-core/reads";
import { readPromise } from "./read-promise.ts";
import type { DesktopReadRuntime } from "./desktop-reads.ts";
import { DateTime, Effect } from "effect";
import { z } from "zod";
import { receiptHold } from "../runs.ts";

/**
 * Moves with this document's lifecycle and receipts, and with `shell`: the host publishes it for
 * every shell-log fact and Pea session change (`publishFeedSources`). A Work write moves it too,
 * and its fact names only that Work: the Timeline cannot name every Work at a document from its
 * args (Wave 2 owes that dep).
 */
export const shellTimelineRead = (runtime: DesktopReadRuntime) =>
  defineRead({
    key: SHELL_TIMELINE_READ,
    input: shellTimelineArgsSchema,
    output: shellTimelineSchema,
    run: Effect.fn("Shell.timeline")(function* ({ document }) {
      yield* recordFeedDeps([
        feedDep.shell,
        feedDep.receipts(document),
        feedDep.document(document),
      ]);
      return runtime.shellTimeline
        ? yield* readPromise(() => runtime.shellTimeline!({ document }))
        : projectShellTimeline(document, [], [], []);
    }),
  });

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

/** Refresh only for facts this Timeline projects. */
export function shellTimelineLogFact(
  { event }: HostFactEntry,
  document: DocumentKey | null = null,
): boolean {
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

type PeaSession = {
  view: {
    ref: RunRef["thread"];
    title: string;
    runs: readonly {
      ref: RunRef;
      phase: RunPhase;
      startedAt?: DateTime.Utc;
      endedAt?: DateTime.Utc;
      reason?: string;
    }[];
  };
  stale?: boolean;
};
/**
 * The engine's sessions, bound after it starts. The engine is the one record of runs: this reads its
 * views and keeps nothing of its own, so the lane is empty while no engine is bound.
 */
function peaSessionPort() {
  let bound: (() => readonly PeaSession[]) | undefined;
  const listeners = new Set<() => void>();
  return {
    bind: (sessions: () => readonly PeaSession[]) => void (bound = sessions),
    read: () => bound?.() ?? [],
    changed: () => listeners.forEach((notify) => notify()),
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => void listeners.delete(notify);
    },
  };
}
export type PeaSessionPort = ReturnType<typeof peaSessionPort>;

const runKey = (run: { thread: string; turn: string }) => JSON.stringify([run.thread, run.turn]);

export function projectShellTimeline(
  document: DocumentKey,
  writes: readonly WorkWriteAck[],
  entries: readonly HostFactEntry[],
  sessions: readonly PeaSession[] = [],
): ShellTimeline {
  const scope = { document };
  const events: ShellTimelineEvent[] = [];
  /** Runs a receipt on this document names. Joined by id, never by time. */
  const receiptRuns = new Set<string>();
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
  const runPhases = new Map<string, ShellTimelineEvent["kind"]>();
  for (const entry of entries) {
    const { event } = entry;
    if (event.kind === "receipt" && event.receipt.body.kind === "document-read") {
      const { target, run } = event.receipt.body;
      if (target.key === document) receiptRuns.add(runKey(run));
    } else if (event.kind === "receipt" && event.receipt.body.kind === "action") {
      const { receipt } = event;
      const action = event.receipt.body.value;
      const hold = receiptHold(action);
      if (!receiptMatchesDocument(action, document, hold)) continue;
      const { heldRefusal, resultHeld } = hold;
      if (action.caller.kind === "pea" && action.caller.run)
        receiptRuns.add(runKey(action.caller.run));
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
        source: { owner: "machine", id: event.lifetime, revision: entry.seq },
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
  for (const { view, stale } of sessions) {
    for (const [index, run] of view.runs.entries()) {
      // A queued run has no start, so it has no span yet.
      if (!run.startedAt || !receiptRuns.has(runKey(run.ref))) continue;
      events.push({
        kind: "pea-run",
        lane: "pea",
        scope,
        source: { owner: "thread", id: view.ref, revision: index },
        at: DateTime.toEpochMillis(run.startedAt),
        endedAt: run.endedAt ? DateTime.toEpochMillis(run.endedAt) : null,
        run: run.ref,
        phase: stale && isActiveRun(run.phase) ? "unknown" : run.phase,
        actor: { kind: "pea", thread: view.ref, run: run.ref },
        label: view.title,
        detail: run.reason ?? null,
        target: { kind: "thread", thread: view.ref },
      });
    }
  }

  // Owner replay order breaks equal timestamps, including distinct revisions of the same item.
  return { events: events.sort((left, right) => left.at - right.at).slice(-SHELL_TIMELINE_LIMIT) };
}
