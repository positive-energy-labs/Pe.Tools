import {
  callerRunRefSchema,
  documentKeySchema,
  SHELL_TIMELINE_LIMIT,
  SHELL_TIMELINE_READ,
  shellTimelineActor,
  shellTimelineArgsSchema,
  shellTimelineSchema,
  workKey,
  type ActionReceipt,
  type DocumentKey,
  type ShellTimeline,
  type ShellTimelineEvent,
  type WorkWriteAck,
} from "@pe/host-contracts/agent";
import { z } from "zod";
import type { HostFactEntry } from "../host-facts.ts";
import type { SyncOccurrence } from "../sync-handoff.ts";

import { feedDep } from "@pe/host-contracts/agent/feed";
import { isActiveRun, type RunPhase } from "@pe/host-contracts/agent/pea-session";
import { defineRead, recordFeedDeps } from "@pe/host-core/reads";
import { DateTime, Effect } from "effect";
import type { DesktopReadRuntime } from "./desktop-reads.ts";
import { readPromise } from "./read-promise.ts";

import { receiptHold } from "../runs.ts";

/** Immutable causal identity, minted before the harness receives a prompt. */
type RunRef = z.infer<typeof callerRunRefSchema>;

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

const runKey = (run: { thread: string; turn: string }) => JSON.stringify([run.thread, run.turn]);

/** One imported sync with the Space observations taken at exactly its `After` basis. */
export interface TimelineSync {
  readonly occurrence: SyncOccurrence;
  readonly observations: ReadonlyArray<string>;
}

const retained = (o: SyncOccurrence) => o.capture.blob !== null;

/** Outcome, synchronizer and content against the previous retained capture, or the gap. */
function syncLabel(o: SyncOccurrence, previous: SyncOccurrence | undefined) {
  const content = !retained(o)
    ? `gap · capture ${o.capture.outcome}`
    : !previous
      ? "first retained capture"
      : previous.capture.contentId === o.capture.contentId
        ? "same content as the previous capture"
        : "content changed since the previous capture";
  return `Sync ${o.status} · ${content}${o.synchronizer ? ` · by ${o.synchronizer}` : ""}`;
}

function syncDetail(o: SyncOccurrence) {
  const parts = [
    ...(o.capture.reason ? [o.capture.reason] : []),
    ...o.gaps.map(
      (g) =>
        `Gap ${g.reason}: revisions ${g.fromRevision ?? "opening"}–${g.toRevision}` +
        (g.count > 1 ? ` (${g.count})` : ""),
    ),
  ];
  return parts.length ? parts.join("; ") : null;
}

export function projectShellTimeline(
  document: DocumentKey,
  writes: readonly WorkWriteAck[],
  entries: readonly HostFactEntry[],
  sessions: readonly PeaSession[] = [],
  syncs: readonly TimelineSync[] = [],
): ShellTimeline {
  const scope = { document };
  const events: ShellTimelineEvent[] = [];
  let previous: SyncOccurrence | undefined;
  for (const { occurrence, observations } of [...syncs].sort((a, b) =>
    a.occurrence.at.localeCompare(b.occurrence.at),
  )) {
    events.push({
      kind: "document-sync",
      lane: "machine",
      scope,
      source: { owner: "machine", id: occurrence.id, revision: occurrence.after.revision },
      at: Date.parse(occurrence.at),
      actor: null,
      label: syncLabel(occurrence, previous),
      detail: syncDetail(occurrence),
      target: {
        kind: "sync",
        id: occurrence.id,
        after: occurrence.after,
        observations: [...observations],
      },
    });
    if (retained(occurrence)) previous = occurrence;
  }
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
