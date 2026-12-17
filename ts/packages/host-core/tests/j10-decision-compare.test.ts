/**
 * J10 · Decision Compare, host half, on the real composed host (`hostCoreLayer`) over `:memory:`
 * pe.db with its production migrations and a durable blob store. No mocks: every row goes through its
 * real owner. The engine is Layer-swapped (as `projectingEngine` is): a sweep that is full-blocked by
 * the duct unless the alternative's proposals remove it; the real Pe.Space.Runner answers the same
 * journey in `apps/host/tests/j10-timeline-sync.test.ts`.
 *
 * - A vs B, B vs its History point, A vs live: each side its own actual Work (400 vs 999 CFM, duct
 *   sizes, space-proposals), its own pins with the host verdict and obstructions, its own rehearsals.
 * - A point holds only the pins kept before its seal; a side never reads another side's state.
 * - A point or alternative of another document refuses `selection.document-mismatch` (409) rather
 *   than resolving against the asked document.
 */
import {
  bindWork,
  canonicalRouteInput,
  documentKeySchema,
  SPACE_PROPOSALS_ROUTE,
  spacePinInputSchema,
  type WorkKey,
} from "@pe/host-contracts/agent";
import type { OpRequestOf } from "@pe/host-contracts/operation-types";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";
import {
  CheckpointHistory,
  hostCoreLayer,
  RunRegistry,
  sha256Hex,
  WorkRead,
  WorkWrite,
  writer,
} from "../src/index.ts";
import { SpaceRunner, SpaceStagingInbox } from "../src/contributions.ts";
import { DesignAlternatives, type AlternativeView } from "../src/history/index.ts";
import { ingestRehearsalOutcome } from "../src/rehearsal/index.ts";
import { compareDecisions } from "../src/selection/index.ts";
import { FeedDeps, RevitFleet } from "../src/services.ts";
import { saveSpacePin } from "../src/space/index.ts";
import { effectTest } from "./effect-test.ts";
import { createInMemoryTestLayer, makeDurableStorage } from "./in-memory-layer.ts";
import { rehearsalOutcome } from "./j9-fixtures.ts";
import { BASIS, KEY, observe, pinBody, psc1 } from "./space-pin-fixtures.ts";

type DecisionCompareRequest = OpRequestOf<"decision.compare">;
const DOC = KEY;
const OTHER = documentKeySchema.parse("project:other");
const fans = bindWork("fans", DOC);
const ducts = bindWork("ducts", DOC);
const proposals = bindWork(SPACE_PROPOSALS_ROUTE, DOC);
const feedSink = Layer.succeed(FeedDeps, { record: () => Effect.void, consume: () => Effect.void });
const DUCT = { handle: { uniqueId: "duct" }, distanceFt: 0 };
const REMOVE_DUCT = {
  kind: "remove",
  id: "remove-duct",
  subject: { placement: { hostDocumentKey: DOC }, uniqueId: "duct" },
};

/** Pe.Space's sweep, Layer-swapped: the duct blocks unless this revision's proposals remove it. */
const sweepEngine = Layer.mergeAll(
  Layer.succeed(
    SpaceRunner,
    SpaceRunner.of({
      replay: ({ request }) =>
        Effect.sync(() => {
          const { snapshot, proposals: asked } = request as {
            snapshot: { observationId: string };
            proposals?: { edits: ReadonlyArray<{ kind: string; subject?: { uniqueId: string } }> };
          };
          const removed = asked?.edits.some(
            (e) => e.kind === "remove" && e.subject?.uniqueId === "duct",
          );
          return {
            schemaVersion: 1,
            status: "answered",
            provenance: {
              observationId: snapshot.observationId,
              proposalsSha256: asked ? sha256Hex(canonicalRouteInput(asked)) : null,
            },
            clearance: removed
              ? { verdict: "full-clear", minClearanceFt: null, obstructions: [] }
              : { verdict: "full-blocked", minClearanceFt: 0, obstructions: [DUCT] },
          };
        }),
    }),
  ),
  SpaceStagingInbox.unavailable,
);

/** The document open in one Revit session at the observed basis: a seal attests its model state. */
const SESSION = "sess-j10";
const docFrame = JSON.stringify({
  incarnationId: BASIS.fence.incarnationId,
  seq: 1,
  documents: [
    {
      openId: BASIS.fence.openId,
      key: KEY,
      source: KEY,
      fence: BASIS.fence,
      title: "J10.rvt",
      path: "/models/J10.rvt",
      isActive: true,
      isFamilyDocument: false,
      changeRevision: BASIS.revision,
      projectHome: null,
    },
  ],
});

const boot = Effect.gen(function* () {
  const memory = createInMemoryTestLayer({ serviceName: "j10", durable: makeDurableStorage() });
  const scope = yield* Scope.make();
  const ctx = yield* Layer.buildWithScope(
    Layer.mergeAll(hostCoreLayer(), feedSink, sweepEngine).pipe(Layer.provideMerge(memory.layer)),
    scope,
  );
  yield* memory.controls.revit.addSession({
    sessionId: SESSION,
    process: { id: 4343, startUtcUnixMs: 1_700_000_000_000, instanceId: "inst-j10" },
    year: 2026,
    sdkSessionId: null,
    buildStamp: null,
    selector: { lane: "test", serviceName: SESSION, sourceRoot: null, installedRoot: null },
  });
  const fleet = Context.get(ctx as Context.Context<RevitFleet>, RevitFleet);
  for (let i = 0; i < 200; i++) {
    yield* memory.controls.revit.pushEvent(SESSION, docFrame);
    if ((yield* fleet.roster).documents.some((d) => d.act.key === KEY)) break;
    yield* Effect.yieldNow;
  }
  expect((yield* fleet.roster).documents.map((d) => d.act.key)).toEqual([KEY]);
  return { ctx, stop: Scope.close(scope, Exit.void) };
});
type Host = Effect.Success<typeof boot>;
const on =
  (host: Host) =>
  <A, E>(effect: Effect.Effect<A, E, any>): Effect.Effect<A, E> =>
    effect.pipe(Effect.provideContext(host.ctx as Context.Context<any>)) as Effect.Effect<A, E>;

const by = Effect.gen(function* () {
  return yield* writer({
    requestId: crypto.randomUUID(),
    caller: { kind: "human", via: "local" },
    readOnly: false,
  }).pipe(Effect.provideService(RunRegistry, yield* RunRegistry));
});
const put = (key: WorkKey, doc: unknown) =>
  Effect.gen(function* () {
    const { revision } = yield* (yield* WorkRead).get(key);
    return yield* (yield* WorkWrite).put(key, { doc, expectedRevision: revision }, yield* by);
  });

/** The crossing the journey pins: a host-derived sweep of the wall's path, blocked by the duct. */
const crossing = (observationId: string, scene: Uint8Array) =>
  saveSpacePin(
    spacePinInputSchema.parse(
      pinBody(observationId, sha256Hex(scene), {
        measurement: {
          derive: "clearance",
          clearance: { widthFt: 0.5, heightFt: 0.5, clearanceFt: 0 },
        },
      }),
    ),
  );
const QUESTION = {
  kind: "clearance",
  clearance: {
    polyline: [
      [0, 0, 0],
      [10, 0, 0],
    ],
    widthFt: 0.5,
    heightFt: 0.5,
    clearanceFt: 0,
  },
} as const;

effectTest("J10: Decision Compare resolves each side by its own owner, by actual values", () =>
  Effect.gen(function* () {
    const host = yield* boot;
    const run = on(host);
    yield* Effect.addFinalizer(() => host.stop);

    // ── Live design, one observed capture, a full-blocked crossing pin, then a History point. ──
    yield* run(put(fans, { fans: { F1: { cfm: 400 } } }));
    yield* run(put(ducts, { runs: { R1: { size: "12x10" } } }));
    const scene = psc1({});
    const observation = yield* run(observe({ scene }));
    const pin = yield* run(crossing(observation.observationId, scene));
    expect(pin.measurement).toMatchObject({
      by: "host",
      verdict: "full-blocked",
      obstructions: [DUCT],
    });
    yield* TestClock.adjust(1_000);
    const point = yield* run(CheckpointHistory.use((h) => h.record(DOC, { kind: "captured" })));
    expect(point.basisId).toBe(observation.basisId);
    yield* TestClock.adjust(1_000);
    // A pin kept after the seal is live evidence only: the point never shows it.
    const later = yield* run(crossing(observation.observationId, scene));

    // ── A: 999 CFM, rehearsed and confirmed. B: bigger duct, removes the duct, keeps the pin. ──
    const store = yield* run(DesignAlternatives);
    const fork = (name: string, pins: string[]) =>
      run(
        Effect.flatMap(by, (w) =>
          store.fork({ document: DOC, point: point.id, name, readings: [], pins }, w),
        ),
      );
    const revise = (view: AlternativeView, work: Array<{ key: WorkKey; doc: unknown }>) =>
      run(
        Effect.flatMap(by, (w) =>
          store.revise(view.alternativeId, { expectedRevision: 0, work }, w),
        ),
      );
    const a = yield* revise(yield* fork("A", []), [
      { key: fans, doc: { fans: { F1: { cfm: 999 } } } },
    ]);
    const b = yield* revise(yield* fork("B", [pin.id]), [
      { key: ducts, doc: { runs: { R1: { size: "14x10" } } } },
      { key: proposals, doc: { edits: [REMOVE_DUCT] } },
    ]);
    const outcome = (view: AlternativeView, over: Record<string, unknown> = {}) =>
      rehearsalOutcome(
        {
          run: crypto.randomUUID(),
          recipeSha256: sha256Hex(`recipe ${view.name}`),
          alternative: { id: view.alternativeId, revision: view.revision },
          documentKey: DOC,
          openingFence: BASIS.fence,
          createdUniqueIds: [],
        },
        over,
      );
    const confirmed = yield* run(ingestRehearsalOutcome(DOC, outcome(a)));
    const cancelled = yield* run(ingestRehearsalOutcome(DOC, outcome(b, { state: "cancelled" })));
    expect([confirmed.state, cancelled.state]).toEqual(["confirmed", "cancelled"]);
    // Today moves on after the fork: live is 500 CFM.
    yield* run(put(fans, { fans: { F1: { cfm: 500 } } }));

    const compare = (
      left: DecisionCompareRequest["left"],
      right: DecisionCompareRequest["right"],
    ) => run(compareDecisions({ document: DOC, left, right, question: QUESTION }));
    const A = { kind: "alternative", alternativeId: a.alternativeId } as const;
    const B = { kind: "alternative", alternativeId: b.alternativeId, revision: 1 } as const;

    // ── A vs B: actual Work values, kept pins, rehearsal standing, the spatial answer. ──
    const ab = yield* compare(A, B);
    expect(ab.left.side).toMatchObject({
      origin: "rehearsed",
      alternative: { name: "A", revision: 1, latest: 1, basePointId: point.id },
      basisId: point.basisId,
      gaps: [],
    });
    expect(ab.right.side).toMatchObject({ origin: "proposed", alternative: { name: "B" } });
    const docs = (view: typeof ab.left) =>
      Object.fromEntries(view.work.map((w) => [w.key.route, w.doc]));
    expect(docs(ab.left)).toEqual({
      fans: { fans: { F1: { cfm: 999 } } },
      ducts: { runs: { R1: { size: "12x10" } } },
    });
    expect(docs(ab.right)).toEqual({
      fans: { fans: { F1: { cfm: 400 } } },
      ducts: { runs: { R1: { size: "14x10" } } },
      [SPACE_PROPOSALS_ROUTE]: { edits: [REMOVE_DUCT] },
    });
    const byRoute = (changes: typeof ab.diff.workChanges) =>
      Object.fromEntries(changes.map(({ key, ...c }) => [key.route, c]));
    expect(byRoute(ab.diff.workChanges)).toEqual({
      ducts: {
        presence: "both",
        added: [],
        removed: [],
        changed: [{ path: ["runs", "R1", "size"], left: "12x10", right: "14x10" }],
      },
      fans: {
        presence: "both",
        added: [],
        removed: [],
        changed: [{ path: ["fans", "F1", "cfm"], left: 999, right: 400 }],
      },
      [SPACE_PROPOSALS_ROUTE]: {
        presence: "right",
        added: [{ path: [], right: { edits: [REMOVE_DUCT] } }],
        removed: [],
        changed: [],
      },
    });
    expect(ab.left.pins).toEqual([]);
    expect(ab.right.pins.map((p) => [p.pin.id, p.pin.measurement.verdict, p.gaps])).toEqual([
      [pin.id, "full-blocked", []],
    ]);
    expect(ab.left.rehearsals).toMatchObject([
      { run: confirmed.run, state: "confirmed", restorationConfirmed: true, answering: true },
    ]);
    expect(ab.right.rehearsals).toMatchObject([
      { run: cancelled.run, state: "cancelled", answering: false },
    ]);
    expect(ab.diff.measurementChanges).toEqual([
      {
        kind: "pin",
        subject: pin.id,
        left: null,
        right: { by: "host", verdict: "full-blocked", valueFt: 0, obstructions: ["duct"] },
        changed: true,
      },
      {
        kind: "rehearsal",
        subject: "rehearsal",
        left: { run: confirmed.run, state: "confirmed", reason: confirmed.reason },
        right: { run: cancelled.run, state: "cancelled", reason: cancelled.reason },
        changed: true,
      },
      {
        kind: "spatial",
        subject: "clearance",
        left: {
          status: "answered",
          verdict: "full-blocked",
          minClearanceFt: 0,
          obstructions: ["duct"],
        },
        right: {
          status: "answered",
          verdict: "full-clear",
          minClearanceFt: null,
          obstructions: [],
        },
        changed: true,
      },
    ]);
    expect(ab.right.spatialAnswer).toMatchObject({
      status: "answered",
      selection: { origin: "proposed", alternative: { id: b.alternativeId, revision: 1 } },
    });

    // ── B vs its History point: the point's own Work and only the pin kept before its seal. ──
    const bp = yield* compare(B, { kind: "point", pointId: point.id });
    expect(bp.right.side).toMatchObject({
      origin: "observed",
      pointId: point.id,
      alternative: null,
      basisId: point.basisId,
      atMs: point.atMs,
    });
    expect(docs(bp.right)).toEqual({
      fans: { fans: { F1: { cfm: 400 } } },
      ducts: { runs: { R1: { size: "12x10" } } },
    });
    expect(bp.right.pins.map((p) => p.pin.id)).toEqual([pin.id]);
    expect(bp.right.rehearsals).toEqual([]);
    expect(byRoute(bp.diff.workChanges)).toMatchObject({
      ducts: { changed: [{ left: "14x10", right: "12x10" }] },
      [SPACE_PROPOSALS_ROUTE]: { presence: "left", removed: [{ path: [] }] },
    });
    expect(byRoute(bp.diff.workChanges).fans).toBeUndefined();
    expect(bp.diff.measurementChanges.find((m) => m.kind === "pin")?.changed).toBe(false);
    expect(bp.diff.measurementChanges.find((m) => m.kind === "spatial")).toMatchObject({
      right: { status: "answered", verdict: "full-blocked", obstructions: ["duct"] },
      changed: true,
    });

    // ── A vs live: today's 500 CFM and every pin of the document, the newest capture's answer. ──
    const al = yield* compare(A, { kind: "live" });
    expect(al.right.side).toMatchObject({ label: "Live", origin: "observed", gaps: [] });
    expect(al.right.side.basisId).toBe(observation.basisId);
    expect(docs(al.right).fans).toEqual({ fans: { F1: { cfm: 500 } } });
    expect(al.right.work.find((w) => w.key.route === "fans")?.revision).toBe(2);
    expect(al.right.pins.map((p) => p.pin.id).sort()).toEqual([pin.id, later.id].sort());
    expect(byRoute(al.diff.workChanges)).toEqual({
      fans: {
        presence: "both",
        added: [],
        removed: [],
        changed: [{ path: ["fans", "F1", "cfm"], left: 999, right: 500 }],
      },
    });
    expect(al.diff.measurementChanges.filter((m) => m.kind === "pin")).toHaveLength(2);
    expect(al.diff.measurementChanges.find((m) => m.kind === "rehearsal")).toMatchObject({
      left: { state: "confirmed" },
      right: null,
    });

    // ── Another document's point or alternative refuses by name; nothing is substituted. ──
    const otherPoint = yield* run(
      CheckpointHistory.use((h) => h.record(OTHER, { kind: "captured" })),
    );
    const otherAlt = yield* run(
      Effect.flatMap(by, (w) =>
        store.fork({ document: OTHER, point: otherPoint.id, name: "X", readings: [], pins: [] }, w),
      ),
    );
    for (const side of [
      { kind: "point", pointId: otherPoint.id },
      { kind: "alternative", alternativeId: otherAlt.alternativeId },
    ] as const)
      expect(yield* Effect.flip(compare(A, side))).toMatchObject({
        problem: "selection.document-mismatch",
        status: 409,
      });
    // A missing revision is its own refusal, never the latest in its place.
    expect(yield* Effect.flip(compare({ ...B, revision: 7 }, A))).toMatchObject({ status: 404 });
  }),
);
