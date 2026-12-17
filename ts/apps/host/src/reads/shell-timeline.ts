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
  type ShellTimelineTarget,
  type WorkWriteAck,
} from "@pe/host-contracts/agent";
import { z } from "zod";
import { CheckpointHistory, listSpacePins, type HistoryPoint } from "@pe/host-core";
import { DesignAlternatives, type AlternativeSummary } from "@pe/host-core/history";
import { RehearsalOutcomes } from "@pe/host-core/rehearsal";
import { keptPins, obstructionIds } from "@pe/host-core/selection";
import type { spacePinSchema } from "@pe/host-contracts/agent";
import type { HostFactEntry } from "../host-facts.ts";
import type { SyncOccurrence } from "../sync-store.ts";

import { feedDep } from "@pe/host-contracts/agent/feed";
import { isActiveRun, type RunPhase } from "@pe/host-contracts/agent/pea-session";
import { defineRead, recordFeedDeps } from "@pe/host-core/reads";
import { DateTime, Effect, Option } from "effect";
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

type Pin = z.output<typeof spacePinSchema>;
/** The document's design record, read from durable History, alternatives, pins and rehearsals. */
export interface TimelineDesign {
  readonly points: ReadonlyArray<{
    readonly point: HistoryPoint;
    readonly routes: ReadonlyArray<string>;
    readonly gaps: ReadonlyArray<string>;
  }>;
  readonly alternatives: ReadonlyArray<{
    readonly summary: AlternativeSummary;
    readonly pins: ReadonlyArray<string>;
    /** Why it stands rejected, from its own kept pins and rehearsals; null when nothing says so. */
    readonly reason: string | null;
  }>;
  readonly pins: ReadonlyArray<Pin>;
}
const NO_DESIGN: TimelineDesign = { points: [], alternatives: [], pins: [] };

const verdictOf = (pin: Pin) =>
  pin.measurement.by === "host"
    ? `${pin.measurement.verdict}${
        obstructionIds(pin.measurement.obstructions).length
          ? ` by ${obstructionIds(pin.measurement.obstructions).join(", ")}`
          : ""
      }`
    : `${pin.measurement.verdict} (sampled by the caller, ${pin.measurement.valueFt} ft)`;

/**
 * Every History point, alternative and crossing pin of these documents, from their owners in pe.db
 * and durable blobs: never Revit, never the disposable cache. A rejection reason is only what the
 * alternative's kept evidence says: a pinned crossing that is blocked, a rehearsal Revit refused.
 */
export const timelineDesign = Effect.fn("Shell.timelineDesign")(function* (
  documents: ReadonlyArray<DocumentKey>,
) {
  const history = yield* CheckpointHistory;
  const store = yield* DesignAlternatives;
  const rehearsals = yield* RehearsalOutcomes;
  const points: Array<TimelineDesign["points"][number]> = [];
  const alternatives: Array<TimelineDesign["alternatives"][number]> = [];
  const pins: Pin[] = [];
  for (const document of documents) {
    for (const point of yield* history.list(document)) {
      const view = yield* history.at(point.id);
      points.push({
        point,
        routes: Option.isSome(view) ? view.value.work.map((w) => w.key.route) : [],
        gaps: Option.isSome(view)
          ? view.value.gaps.map((g) => `${g.role} ${g.subject} ${g.reason}`)
          : ["the point can no longer be read"],
      });
    }
    for (const summary of yield* store.list(document)) {
      const kept = yield* keptPins(summary.evidence);
      const outcomes = yield* rehearsals.ofRevision({
        id: summary.alternativeId,
        revision: summary.revision,
      });
      const refused = outcomes.rehearsal ? undefined : outcomes.runs[0];
      const reasons = [
        ...kept.pins
          .filter((pin) => pin.measurement.verdict === "full-blocked")
          .map((pin) => `Pinned crossing ${pin.id} is ${verdictOf(pin)}`),
        ...(refused
          ? [
              `Rehearsal ${refused.run} ${refused.state}${refused.reason ? `: ${refused.reason}` : ""}`,
            ]
          : []),
        ...kept.gaps.map((gap) => `${gap.subject} is ${gap.reason}`),
      ];
      alternatives.push({
        summary,
        pins: summary.evidence.filter((e) => e.kind === "space-pin").map((e) => e.id),
        reason: reasons.length ? reasons.join("; ") : null,
      });
    }
    pins.push(...(yield* listSpacePins(document)));
  }
  return { points, alternatives, pins } satisfies TimelineDesign;
});

const pointLabel = {
  captured: "History point captured",
  write: "History point after a write",
  restore: "History point after a restore",
};

function designEvents(document: DocumentKey, design: TimelineDesign): ShellTimelineEvent[] {
  const scope = { document };
  const events: ShellTimelineEvent[] = [];
  for (const { point, routes, gaps } of design.points)
    events.push({
      kind: "history-point",
      lane: point.reason.kind === "write" ? "machine" : "work",
      scope,
      source: { owner: "history", id: point.id, revision: point.seq },
      at: point.atMs,
      actor: null,
      label: pointLabel[point.reason.kind],
      detail:
        [
          routes.length ? `Work: ${routes.join(", ")}` : "No Work",
          ...(point.basisId ? [] : ["no attested Space model state"]),
          ...gaps.map((g) => `gap: ${g}`),
        ].join("; ") || null,
      target: { kind: "point", id: point.id, document: point.document },
    });
  for (const { summary, pins, reason } of design.alternatives) {
    const target = (revision: number): ShellTimelineTarget => ({
      kind: "alternative",
      id: summary.alternativeId,
      revision,
      basePointId: summary.basePointId,
      pins: [...pins],
      reason,
    });
    events.push({
      kind: "alternative-fork",
      lane: "work",
      scope,
      source: { owner: "design", id: summary.alternativeId, revision: 0 },
      at: summary.createdAtMs,
      actor: null,
      label: `Alternative ${summary.name}`,
      detail: reason ? `Rejected: ${reason}` : `Forked from History point ${summary.basePointId}`,
      target: target(summary.latest),
    });
    for (const adoption of summary.adoptions)
      events.push({
        kind: "alternative-adopted",
        lane: "work",
        scope,
        source: { owner: "design", id: summary.alternativeId, revision: adoption.revision },
        at: adoption.atMs,
        actor: null,
        label: `Adopted ${summary.name} r${adoption.revision}`,
        detail: adoption.published.map((p) => `${p.key.route} r${p.revision}`).join(", ") || null,
        target: target(adoption.revision),
      });
  }
  for (const pin of design.pins)
    events.push({
      kind: "crossing-pin",
      lane: "work",
      scope,
      source: { owner: "design", id: pin.id, revision: 0 },
      at: pin.pinnedAtMs,
      actor: null,
      label: `Crossing pinned · ${verdictOf(pin)}`,
      detail: pin.omissions.length
        ? `${pin.omissions.length} omission(s): ${pin.omissions.map((o) => o.reason).join(", ")}`
        : null,
      target: { kind: "pin", id: pin.id, verdict: pin.measurement.verdict, subject: pin.subject },
    });
  return events;
}

export function projectShellTimeline(
  document: DocumentKey,
  writes: readonly WorkWriteAck[],
  entries: readonly HostFactEntry[],
  sessions: readonly PeaSession[] = [],
  syncs: readonly TimelineSync[] = [],
  design: TimelineDesign = NO_DESIGN,
): ShellTimeline {
  const scope = { document };
  const events: ShellTimelineEvent[] = designEvents(document, design);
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
