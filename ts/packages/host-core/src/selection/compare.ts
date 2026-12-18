/**
 * `compareDecisions` (MAP J10, ADR 0075): the one owner of Decision Compare, served to the web
 * Compare view and Pea alike by the host-local `decision.compare` operation. Each side is exactly one
 * J2 selection resolved here, through the stores that own it:
 *
 * - a History point: `DesignSelectionResolver.point` (refuses another document), its captured Work,
 *   the crossing pins it held (kept before its seal, over evidence it sealed), its own evidence;
 * - an alternative revision: `DesignSelectionResolver.proposals` (refuses another document), its
 *   verified Work documents (`DesignAlternatives.get`), the pins it keeps by content, its rehearsals
 *   (`RehearsalOutcomes.ofRevision`) and its base point's model state;
 * - live: the document's current Work through its owner rows, every pin of the document, and the
 *   captures of its model state now, resolved by the same owner as the live Space door and the
 *   History seal (`space/live-state.ts`): never an acquisition, never a session. No capture of that
 *   state is a gap, never an older one; with the model closed the side is its last capture, dated.
 *
 * A pin measured at another model state than its side's is shown with when it was measured, never
 * as that side's measurement.
 *
 * Nothing on one side is ever filled from another: an unreadable input is that side's gap. An optional
 * Space question is answered offline on each side through `querySpace`, the one Space dispatch.
 *
 * Portable: no Node module.
 */
import {
  canonicalRouteInput,
  documentKeySchema,
  jsonValue,
  parseWorkKey,
  spacePinSchema,
  type DocumentKey,
  type JsonValue,
  type WorkKey,
} from "@pe/host-contracts/agent";
import type {
  HostSessionScope,
  OpRequestOf,
  OpResponseOf,
} from "@pe/host-contracts/operation-types";
import { Clock, Effect, Option } from "effect";
import type { z } from "zod";
import { makeAlternativeReader } from "../history/alternative-reader.ts";
import { parseRow } from "../history/alternative-rows.ts";
import { DesignAlternatives, type AlternativeView } from "../history/alternatives.ts";
import { changedPaths, valueAt, workAddress } from "../journal/json.ts";
import { documentWorks } from "../journal/work-rows.ts";
import { AuthorityDb } from "../ports.ts";
import { RehearsalOutcomes } from "../rehearsal/store.ts";
import { Refused, RevitFleet, WorkRoutes } from "../services.ts";
import { sha256Hex } from "../sha256.ts";
import {
  activeSet,
  capturesNow,
  lastCaptured,
  liveModelState,
  notCaptured,
} from "../space/live-state.ts";
import { SpaceObservations, type SpaceObservationRecord } from "../space/observations.ts";
import { listSpacePins, pinGaps } from "../space/pins.ts";
import { gapResult, querySpace } from "../space/replay.ts";
import { workContentBytes } from "./inputs.ts";
import { DesignSelectionResolver } from "./resolver.ts";
import { OBSERVED, observedLabel } from "./schema.ts";

type DecisionCompareRequest = OpRequestOf<"decision.compare">;
type DecisionCompareResult = OpResponseOf<"decision.compare">;
type CompareSide = DecisionCompareRequest["left"];
type Wire = DecisionCompareResult["left"];
/** One side as resolved here: the wire view, its Work keys and pins still typed for the diff. */
type View = Omit<Wire, "pins" | "work"> & {
  readonly pins: ReadonlyArray<PinRead>;
  readonly work: ReadonlyArray<ReturnType<typeof work>>;
};
type PinRead = Effect.Success<ReturnType<typeof pinRead>>;
type WorkChange = DecisionCompareResult["diff"]["workChanges"][number];
type MeasurementChange = DecisionCompareResult["diff"]["measurementChanges"][number];
type Side = Wire["side"];
type SideGap = Side["gaps"][number];
type Question = NonNullable<DecisionCompareRequest["question"]>;
type Pin = z.output<typeof spacePinSchema>;

const refused = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });
const unavailable = () => refused("compare.unavailable", 503, "Compare storage could not be read");

/**
 * What a sweep names as obstructions, nearest first: the element's `uniqueId`, or for proposed
 * geometry Pe.Space added (whose `uniqueId` is empty) the proposal edit's id.
 */
export const obstructionIds = (obstructions: ReadonlyArray<unknown>): string[] =>
  obstructions.flatMap((o) => {
    const handle = valueAt(o, ["handle"]);
    const id = [valueAt(handle, ["uniqueId"]), valueAt(handle, ["proposal"])].find(
      (v): v is string => typeof v === "string" && v.length > 0,
    );
    return id ? [id] : [];
  });

/** The crossing pins an alternative revision keeps by content, each verified; any other is a gap. */
export const keptPins = Effect.fn("Compare.keptPins")(function* (
  evidence: AlternativeView["evidence"],
) {
  const { fetch } = yield* makeAlternativeReader;
  const pins: Pin[] = [];
  const gaps: SideGap[] = [];
  for (const kept of evidence) {
    if (kept.kind !== "space-pin") continue;
    const found = yield* fetch(kept.sha256);
    const text = found.kind === "verified" ? new TextDecoder().decode(found.bytes) : null;
    const parsed = text === null ? null : parseRow(spacePinSchema, text);
    if (parsed) pins.push(parsed);
    else
      gaps.push({ subject: `pin ${kept.id}`, reason: text === null ? found.kind : "unreadable" });
  }
  return { pins, gaps };
});

/** The schedule readings a revision keeps by content, each verified or named missing or corrupt. */
const keptReadings = Effect.fn("Compare.keptReadings")(function* (
  evidence: AlternativeView["evidence"],
) {
  const { fetch } = yield* makeAlternativeReader;
  const readings: Array<Wire["scheduleReadings"][number]> = [];
  for (const kept of evidence) {
    if (kept.kind !== "schedule-reading") continue;
    const found = yield* fetch(kept.sha256);
    readings.push({ id: kept.id, state: found.kind });
  }
  return readings;
});

/**
 * One pin as a side holds it: its unreadable evidence, and when it was measured at another model
 * state than the side's own (`basisId`), a `model-state` gap saying when: never that side's measure.
 */
const pinRead = Effect.fn("Compare.pinRead")(function* (pin: Pin, side: string | null) {
  const gaps: Array<Record<string, JsonValue>> = [...(yield* pinGaps(pin))];
  const observations = yield* SpaceObservations;
  const measured = Option.getOrNull(
    yield* observations.getById(pin.selection.observationIds[0] ?? ""),
  );
  if (side === null || measured?.basisId !== side) {
    const at = measured
      ? `revision ${measured.host.revision} (opening ${measured.host.fence.openId}), read ${measured.observedAt}`
      : `revision ${pin.selection.basis.revision}, from evidence no longer stored`;
    gaps.push({
      role: "model-state",
      basisId: measured?.basisId ?? null,
      observedAt: measured?.observedAt ?? null,
      reason: `Pinned at another model state: measured at ${at}; ${
        side === null ? "this side holds no capture of its own" : "this side reads another"
      }.`,
    });
  }
  return { pin, gaps };
});
const current = (read: PinRead) => !read.gaps.some((g) => g.role === "model-state");

/** One Work as the side holds it; `sha256` is the stored digest where the owner kept one. */
const work = (
  key: WorkKey,
  revision: number | null,
  doc: unknown,
  sha256: string = sha256Hex(workContentBytes(doc)),
) => ({ key, revision, sha256, doc: jsonValue.parse(doc) }) satisfies Wire["work"][number];

const pointSide = Effect.fn("Compare.point")(function* (
  document: DocumentKey,
  selection: Extract<CompareSide, { kind: "point" }>,
  question: Question | undefined,
) {
  const resolver = yield* DesignSelectionResolver;
  const view = yield* resolver.point({
    document,
    target: { kind: "point", id: selection.pointId },
    intent: "saved",
    origin: OBSERVED,
  });
  const observations = yield* SpaceObservations;
  const pins: PinRead[] = [];
  // Only pins committed before the seal (transaction order), over evidence the point also sealed.
  for (const pin of yield* listSpacePins(document, view.pinnedThrough)) {
    let sealed = true;
    for (const id of pin.selection.observationIds) {
      const record = yield* observations.getById(id);
      sealed &&= Option.isSome(record) && record.value.commitSeq <= view.observedThrough;
    }
    if (sealed) pins.push(yield* pinRead(pin, view.point.basisId));
  }
  const side: Side = {
    selection,
    label: `History point ${new Date(view.point.atMs).toISOString()}`,
    origin: "observed",
    rehearsalStanding: null,
    document,
    pointId: view.point.id,
    alternative: null,
    basisId: view.point.basisId,
    atMs: view.point.atMs,
    gaps: [
      ...view.gaps.map((g) => ({ subject: `${g.role} ${g.subject}`, reason: g.reason })),
      ...(view.point.openingGap
        ? [{ subject: "Space evidence", reason: view.point.openingGap.reason }]
        : []),
    ],
  };
  return {
    side,
    work: view.work.map((w) => work(w.key, w.revision, w.doc, w.sha256)),
    pins,
    scheduleReadings: [],
    rehearsals: [],
    spatialAnswer: question
      ? yield* querySpace({ documentKey: document, question }, view.point.id)
      : null,
  } satisfies View;
});

const alternativeSide = Effect.fn("Compare.alternative")(function* (
  document: DocumentKey,
  selection: Extract<CompareSide, { kind: "alternative" }>,
  question: Question | undefined,
) {
  const resolver = yield* DesignSelectionResolver;
  const view = yield* (yield* DesignAlternatives).get(selection.alternativeId, selection.revision);
  const gaps: SideGap[] = view.gaps.map((g) => ({ subject: g.subject, reason: g.reason }));
  const alternative = { id: view.alternativeId, revision: view.revision };
  // The revision's proposals are resolved once, by the side's question or else on their own: another
  // document refuses before anything shows; unreadable proposals are this side's typed gap, beside
  // its Work, pins and the other side.
  const unreadable = (e: Refused) =>
    Effect.sync(() => {
      gaps.push({ subject: "space-proposals", reason: e.message });
      return question
        ? gapResult(
            question.kind,
            {
              intent: "analysis",
              origin: "proposed",
              point: view.basePointId,
              alternative: { ...alternative, proposalsSha256: null },
              laterEvidence: [],
            },
            null,
            { kind: "proposals-unreadable", reason: e.message },
          )
        : null;
    });
  const spatialAnswer = yield* (
    question
      ? querySpace({ alternative, documentKey: document, question }, null)
      : Effect.as(resolver.proposals(alternative, document), null)
  ).pipe(Effect.catchIf((e) => e.problem === "alternative.gap", unreadable));
  const base = yield* resolver
    .point({
      document,
      target: { kind: "point", id: view.basePointId },
      intent: "saved",
      origin: OBSERVED,
    })
    .pipe(
      Effect.map(Option.some),
      Effect.catchIf(
        (e) => e.problem === "history.unavailable",
        (e) => Effect.sync(() => (gaps.push({ subject: "base point", reason: e.message }), null)),
      ),
    );
  const point = base && Option.isSome(base) ? base.value.point : null;
  if (point?.openingGap) gaps.push({ subject: "Space evidence", reason: point.openingGap.reason });
  const basisId = point?.basisId ?? null;
  const kept = yield* keptPins(view.evidence);
  gaps.push(...kept.gaps);
  const pins: PinRead[] = [];
  for (const pin of kept.pins) pins.push(yield* pinRead(pin, basisId));
  const outcomes = yield* (yield* RehearsalOutcomes).ofRevision({
    id: view.alternativeId,
    revision: view.revision,
  });
  const rehearsals: View["rehearsals"] = outcomes.runs.map((run) => ({
    run: run.run,
    state: run.state,
    claimed: run.claimed,
    reason: run.reason,
    method: run.method,
    recipeSha256: run.recipeSha256,
    systems: run.systems.map((s) => jsonValue.parse(s)),
    restorationConfirmed: run.restoration.confirmed,
    observationId: run.observationId,
    recordedMs: run.recordedMs,
    answering: outcomes.rehearsal?.run === run.run,
  }));
  const scheduleReadings = yield* keptReadings(view.evidence);
  gaps.push(
    ...scheduleReadings
      .filter((r) => r.state !== "verified")
      .map((r) => ({ subject: `schedule reading ${r.id}`, reason: r.state })),
  );
  const side: Side = {
    selection,
    label: `Alternative ${view.name} r${view.revision}`,
    // The side's Work and spatial answer are the proposals; Revit's rehearsal stands apart.
    origin: "proposed",
    rehearsalStanding: (outcomes.rehearsal ?? outcomes.runs[0])?.state ?? null,
    document,
    pointId: null,
    alternative: {
      id: view.alternativeId,
      name: view.name,
      revision: view.revision,
      latest: view.latest,
      basePointId: view.basePointId,
    },
    basisId,
    atMs: view.atMs,
    gaps,
  };
  return {
    side,
    work: view.docs.map((d) => work(d.key, null, d.doc)),
    pins,
    scheduleReadings,
    rehearsals,
    spatialAnswer,
  } satisfies View;
});

/**
 * The Live side: the document's model state now, as the roster attests it (`live-state.ts`), the
 * same owner as the live Space door and the History seal. Open with no capture of that state is a
 * gap naming the last capture there is. Closed, the side is its last capture, labelled by it.
 */
const liveSide = Effect.fn("Compare.live")(function* (
  selection: Extract<CompareSide, { kind: "live" }>,
  document: DocumentKey,
  question: Question | undefined,
  scope: HostSessionScope,
) {
  const routes = yield* WorkRoutes;
  const current = yield* (yield* AuthorityDb)
    .read((db) => documentWorks(db, document, routes, parseWorkKey))
    .pipe(Effect.mapError(unavailable));
  const state = liveModelState(yield* (yield* RevitFleet).roster, document, scope);
  const last = state?.kind === "gap" ? null : yield* lastCaptured(document);
  const now =
    state?.kind === "open"
      ? activeSet(yield* capturesNow(state))
      : last
        ? activeSet(yield* (yield* SpaceObservations).getByBasisId(last.basisId))
        : [];
  const gaps: SideGap[] = [];
  if (!now.length) {
    const reason =
      state?.kind === "gap"
        ? state.gap.reason
        : state
          ? notCaptured(state, last)
          : `No capture of ${document} is stored.`;
    gaps.push({ subject: "Space evidence", reason });
  }
  const basisId = now[0]?.basisId ?? null;
  const pins: PinRead[] = [];
  for (const pin of yield* listSpacePins(document)) pins.push(yield* pinRead(pin, basisId));
  const side: Side = {
    selection,
    label:
      state?.kind === "gap"
        ? "Live opening unresolved"
        : state
          ? "Live"
          : last
            ? `Last captured ${last.observedAt}, opening ${last.host.fence.openId}`
            : "Not open in Revit, never captured",
    origin: "observed",
    rehearsalStanding: null,
    document,
    pointId: null,
    alternative: null,
    basisId,
    atMs: yield* Clock.currentTimeMillis,
    gaps,
  };
  const host = (now[0] as SpaceObservationRecord | undefined)?.host;
  const spatialAnswer = !question
    ? null
    : host
      ? yield* querySpace(
          { basis: host, observationIds: now.map((r) => r.observationId), question },
          null,
        )
      : gapResult(
          question.kind,
          observedLabel("live", null),
          null,
          state?.kind === "gap"
            ? state.gap
            : {
                kind: "missing-observation",
                reason: gaps[0]!.reason,
              },
        );
  return {
    side,
    work: current.map((w) => work(w.key, w.revision, w.doc)),
    pins,
    scheduleReadings: [],
    rehearsals: [],
    spatialAnswer,
  } satisfies View;
});

/** Leaf paths per Work, joined by Work address; each change carries both actual values. */
const workChanges = (left: View["work"], right: View["work"]): WorkChange[] => {
  const addresses = [...new Set([...left, ...right].map((w) => workAddress(w.key)))].sort();
  return addresses.flatMap((address): WorkChange[] => {
    const l = left.find((w) => workAddress(w.key) === address);
    const r = right.find((w) => workAddress(w.key) === address);
    const added: Array<WorkChange["added"][number]> = [];
    const removed: Array<WorkChange["removed"][number]> = [];
    const changed: Array<WorkChange["changed"][number]> = [];
    for (const at of changedPaths(l?.doc, r?.doc)) {
      const path = [...at];
      const before = valueAt(l?.doc, path);
      const after = valueAt(r?.doc, path);
      if (before === undefined) added.push({ path, right: jsonValue.parse(after) });
      else if (after === undefined) removed.push({ path, left: jsonValue.parse(before) });
      else changed.push({ path, left: jsonValue.parse(before), right: jsonValue.parse(after) });
    }
    const presence = l && r ? "both" : l ? "left" : "right";
    const key = (l ?? r)!.key;
    return added.length + removed.length + changed.length
      ? [{ key, presence, added, removed, changed }]
      : [];
  });
};

const measured = (pin: Pin | undefined): JsonValue =>
  pin
    ? {
        by: pin.measurement.by,
        verdict: pin.measurement.verdict,
        valueFt: pin.measurement.valueFt,
        obstructions:
          pin.measurement.by === "host" ? obstructionIds(pin.measurement.obstructions) : [],
      }
    : null;
const standing = (view: View): JsonValue => {
  const answering = view.rehearsals.find((r) => r.answering) ?? view.rehearsals[0];
  return answering
    ? { run: answering.run, state: answering.state, reason: answering.reason }
    : { run: null, state: "none", reason: null };
};
/**
 * Elapsed-time fields Pe.Space stamps on its answers (`ms`, `totalMs`, `replayMs`, a route's
 * `acquisitionMs`, `searchMs`, `verificationMs`, …): never a difference between two sides. Every
 * Space contract names a duration `ms` or `<phase>Ms`, so the class is matched, not a list.
 */
const TIMING = /^(?:ms|.*Ms)$/;
const withoutTiming = (value: unknown): JsonValue =>
  jsonValue.parse(
    JSON.parse(
      JSON.stringify(value ?? null, (key, v: unknown) => (TIMING.test(key) ? undefined : v)),
    ),
  );
/** The substantive answer of any question kind: status, gap and the whole answer minus timings. */
const spatial = (answer: View["spatialAnswer"]): JsonValue =>
  answer
    ? {
        status: answer.status,
        gap: withoutTiming(answer.gap),
        answer: withoutTiming(answer.answer),
      }
    : null;
const change = (
  kind: MeasurementChange["kind"],
  subject: string,
  left: JsonValue,
  right: JsonValue,
): MeasurementChange => ({
  kind,
  subject,
  left,
  right,
  changed: canonicalRouteInput(left) !== canonicalRouteInput(right),
});

const measurementChanges = (left: View, right: View, question: Question | undefined) => {
  const out: MeasurementChange[] = [];
  const ids = [...new Set([...left.pins, ...right.pins].map((p) => p.pin.id))].sort();
  // A pin measured at another model state is not that side's measurement: null there.
  const at = (view: View, id: string) => view.pins.find((p) => p.pin.id === id && current(p))?.pin;
  for (const id of ids)
    out.push(change("pin", id, measured(at(left, id)), measured(at(right, id))));
  const alternative = (view: View) => view.side.alternative !== null;
  if (alternative(left) || alternative(right))
    out.push(
      change(
        "rehearsal",
        "rehearsal",
        alternative(left) ? standing(left) : null,
        alternative(right) ? standing(right) : null,
      ),
    );
  if (question)
    out.push(
      change("spatial", question.kind, spatial(left.spatialAnswer), spatial(right.spatialAnswer)),
    );
  return out;
};

/** Both sides, resolved independently by their owners, and their field-level differences. */
export const compareDecisions = Effect.fn("Selection.compare")(function* (
  request: DecisionCompareRequest,
  scope: HostSessionScope = {},
) {
  const { question } = request;
  // The row carries document keys as strings (the root contract cannot name the agent brand).
  const documentOf = (key: string) => {
    const parsed = documentKeySchema.safeParse(key);
    return parsed.success
      ? Effect.succeed(parsed.data)
      : Effect.fail(refused("compare.invalid", 400, `Not a document key: ${key}`));
  };
  const document = yield* documentOf(request.document);
  // Both sides are of `document`: a live side naming another refuses before anything is read.
  for (const side of [request.left, request.right])
    if (side.kind === "live" && side.document !== undefined) {
      const live = yield* documentOf(side.document);
      if (live !== document)
        return yield* refused(
          "selection.document-mismatch",
          409,
          `The live side names ${live}; this comparison is of ${document}.`,
        );
    }
  const resolve = (selection: CompareSide) =>
    selection.kind === "point"
      ? pointSide(document, selection, question)
      : selection.kind === "alternative"
        ? alternativeSide(document, selection, question)
        : liveSide(selection, document, question, scope);
  const left = yield* resolve(request.left);
  const right = yield* resolve(request.right);
  return {
    document,
    left,
    right,
    diff: {
      workChanges: workChanges(left.work, right.work),
      measurementChanges: measurementChanges(left, right, question),
    },
  } satisfies DecisionCompareResult;
});
