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
 *   newest observed capture: never an acquisition, never a session.
 *
 * Nothing on one side is ever filled from another: an unreadable input is that side's gap. An optional
 * Space question is answered offline on each side through `querySpace`, the one Space dispatch.
 *
 * Portable: no Node module.
 */
import {
  documentKeySchema,
  jsonValue,
  parseWorkKey,
  spacePinSchema,
  type DocumentKey,
  type JsonValue,
  type WorkKey,
} from "@pe/host-contracts/agent";
import type { OpRequestOf, OpResponseOf } from "@pe/host-contracts/operation-types";
import { and, eq, gte, lt } from "drizzle-orm";
import { Clock, Effect, Option } from "effect";
import type { z } from "zod";
import { makeAlternativeReader } from "../history/alternative-reader.ts";
import { parseRow } from "../history/alternative-rows.ts";
import { DesignAlternatives, type AlternativeView } from "../history/alternatives.ts";
import { historyKv } from "../history/schema.ts";
import { changedPaths, valueAt, workAddress } from "../journal/json.ts";
import { documentWorks } from "../journal/work-rows.ts";
import { AuthorityDb } from "../ports.ts";
import { RehearsalOutcomes } from "../rehearsal/store.ts";
import { Refused, WorkRoutes } from "../services.ts";
import { sha256Hex } from "../sha256.ts";
import { NS_BASIS, SpaceObservations, type SpaceObservationRecord } from "../space/observations.ts";
import { listSpacePins, pinGaps } from "../space/pins.ts";
import { querySpace } from "../space/replay.ts";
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

/** The newest observed capture of one document by commit order, across its openings; none is null. */
const newestObserved = Effect.fn("Compare.newestObserved")(function* (document: DocumentKey) {
  const head = `[${JSON.stringify(document)},`;
  const ids = yield* (yield* AuthorityDb)
    .read((db) =>
      db
        .select({ value: historyKv.value })
        .from(historyKv)
        .where(
          and(eq(historyKv.ns, NS_BASIS), gte(historyKv.key, head), lt(historyKv.key, `${head}￿`)),
        )
        .all()
        .map((row) => row.value),
    )
    .pipe(Effect.mapError(unavailable));
  const observations = yield* SpaceObservations;
  let newest: SpaceObservationRecord | null = null;
  for (const id of new Set(ids)) {
    const found = yield* observations.getById(id);
    if (Option.isSome(found) && (!newest || found.value.commitSeq > newest.commitSeq))
      newest = found.value;
  }
  return newest;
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

const pinRead = (pin: Pin) => Effect.map(pinGaps(pin), (gaps) => ({ pin, gaps }));

/** One Work as the side holds it; `sha256` is the stored digest where the owner kept one. */
const work = (
  key: WorkKey,
  revision: number | null,
  doc: unknown,
  sha256: string = sha256Hex(workContentBytes(doc)),
) => ({ key, revision, sha256, doc: jsonValue.parse(doc) }) satisfies Wire["work"][number];

/** A gap the side's question met before anything replayed: no evidence to answer from. */
const noEvidence = (question: Question, reason: string) => ({
  kind: question.kind,
  status: "gap" as const,
  liveSession: null,
  provenance: null,
  gap: { kind: "missing-observation", reason },
  answer: null,
  selection: observedLabel("live", null),
});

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
  for (const pin of yield* listSpacePins(document)) {
    if (pin.pinnedAtMs > view.point.atMs) continue;
    let sealed = true;
    for (const id of pin.selection.observationIds) {
      const record = yield* observations.getById(id);
      sealed &&= Option.isSome(record) && record.value.commitSeq <= view.observedThrough;
    }
    if (sealed) pins.push(yield* pinRead(pin));
  }
  const side: Side = {
    selection,
    label: `History point ${new Date(view.point.atMs).toISOString()}`,
    origin: "observed",
    document,
    pointId: view.point.id,
    alternative: null,
    basisId: view.point.basisId,
    atMs: view.point.atMs,
    gaps: view.gaps.map((g) => ({ subject: `${g.role} ${g.subject}`, reason: g.reason })),
  };
  return {
    side,
    work: view.work.map((w) => work(w.key, w.revision, w.doc, w.sha256)),
    pins,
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
  // The resolver's own read of this exact revision: another document refuses before anything shows.
  yield* resolver.proposals({ id: view.alternativeId, revision: view.revision }, document).pipe(
    Effect.catchIf(
      (e) => e.problem === "alternative.gap",
      (e) => Effect.sync(() => gaps.push({ subject: "space-proposals", reason: e.message })),
    ),
  );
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
  const kept = yield* keptPins(view.evidence);
  gaps.push(...kept.gaps);
  const pins: PinRead[] = [];
  for (const pin of kept.pins) pins.push(yield* pinRead(pin));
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
  const side: Side = {
    selection,
    label: `Alternative ${view.name} r${view.revision}`,
    origin: outcomes.rehearsal ? "rehearsed" : "proposed",
    document,
    pointId: null,
    alternative: {
      id: view.alternativeId,
      name: view.name,
      revision: view.revision,
      latest: view.latest,
      basePointId: view.basePointId,
    },
    basisId: base && Option.isSome(base) ? base.value.point.basisId : null,
    atMs: view.atMs,
    gaps,
  };
  const alternative = { id: view.alternativeId, revision: view.revision };
  return {
    side,
    work: view.docs.map((d) => work(d.key, null, d.doc)),
    pins,
    rehearsals,
    spatialAnswer: question
      ? yield* querySpace({ alternative, documentKey: document, question }, null)
      : null,
  } satisfies View;
});

const liveSide = Effect.fn("Compare.live")(function* (
  selection: Extract<CompareSide, { kind: "live" }>,
  document: DocumentKey,
  question: Question | undefined,
) {
  const routes = yield* WorkRoutes;
  const current = yield* (yield* AuthorityDb)
    .read((db) => documentWorks(db, document, routes, parseWorkKey))
    .pipe(Effect.mapError(unavailable));
  const pins: PinRead[] = [];
  for (const pin of yield* listSpacePins(document)) pins.push(yield* pinRead(pin));
  const newest = yield* newestObserved(document);
  const side: Side = {
    selection,
    label: "Live",
    origin: "observed",
    document,
    pointId: null,
    alternative: null,
    basisId: newest?.basisId ?? null,
    atMs: yield* Clock.currentTimeMillis,
    gaps: [],
  };
  const spatialAnswer = !question
    ? null
    : newest
      ? yield* querySpace({ basis: newest.host, question }, null)
      : noEvidence(question, `No observed capture of ${document} is stored; nothing is acquired.`);
  return {
    side,
    work: current.map((w) => work(w.key, w.revision, w.doc)),
    pins,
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
const spatial = (answer: View["spatialAnswer"]): JsonValue => {
  if (!answer) return null;
  if (answer.status === "gap")
    return { status: "gap", gap: jsonValue.parse(valueAt(answer.gap, ["kind"]) ?? null) };
  const verdict = valueAt(answer.answer, ["verdict"]);
  const clearance = valueAt(answer.answer, ["minClearanceFt"]);
  const obstructions = valueAt(answer.answer, ["obstructions"]);
  return {
    status: "answered",
    verdict: typeof verdict === "string" ? verdict : null,
    minClearanceFt: typeof clearance === "number" ? clearance : null,
    obstructions: Array.isArray(obstructions) ? obstructionIds(obstructions) : [],
  };
};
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
  changed: JSON.stringify(left) !== JSON.stringify(right),
});

const measurementChanges = (left: View, right: View, question: Question | undefined) => {
  const out: MeasurementChange[] = [];
  const ids = [...new Set([...left.pins, ...right.pins].map((p) => p.pin.id))].sort();
  for (const id of ids)
    out.push(
      change(
        "pin",
        id,
        measured(left.pins.find((p) => p.pin.id === id)?.pin),
        measured(right.pins.find((p) => p.pin.id === id)?.pin),
      ),
    );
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
  const resolve = (selection: CompareSide) =>
    selection.kind === "point"
      ? pointSide(document, selection, question)
      : selection.kind === "alternative"
        ? alternativeSide(document, selection, question)
        : Effect.flatMap(documentOf(selection.document ?? document), (live) =>
            liveSide(selection, live, question),
          );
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
