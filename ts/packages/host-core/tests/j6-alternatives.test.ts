/**
 * J6 · Fork a decision, on the real composed host (`hostCoreLayer`) over `:memory:` pe.db with its
 * production migrations and a durable blob store reopened by the next boot. No mocks: the Revit
 * wire is the in-memory transport, counted, and every Work write goes through the real journal.
 */
import {
  bindWork,
  canonicalTargetKey,
  parameterValuesWork,
  spacePinInputSchema,
  SPACE_PROPOSALS_ROUTE,
  type WorkKey,
} from "@pe/host-contracts/agent";
import { Context, Effect, Exit, Layer, Option, Scope } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";
import {
  CheckpointHistory,
  hostCoreLayer,
  RevitTransport,
  RunRegistry,
  sha256Hex,
  WorkRead,
  WorkWrite,
  writer,
  type WireRequest,
} from "../src/index.ts";
import { DesignAlternatives, type AlternativeView } from "../src/history/index.ts";
import { saveSpacePin } from "../src/space/index.ts";
import { SpaceRunner, SpaceStagingInbox } from "../src/contributions.ts";
import { FeedDeps } from "../src/services.ts";
import {
  resolveCell,
  stagedAt,
  type ParameterValuesDoc,
  type ScheduleView,
} from "../src/selection/index.ts";
import { effectTest } from "./effect-test.ts";
import {
  createInMemoryTestLayer,
  makeDurableStorage,
  type DurableStorage,
} from "./in-memory-layer.ts";
import { equipmentView, groupedSchedule, SVZ24_INSTANCES } from "./j6-fixtures.ts";
import { KEY, observe, pinBody, psc1 } from "./space-pin-fixtures.ts";

const DOC = KEY;
const fans = bindWork("fans", DOC);
const ducts = bindWork("ducts", DOC);
const scripts = bindWork("scripts", DOC);
const values = parameterValuesWork(DOC);
const LIVE: ReadonlyArray<WorkKey> = [fans, ducts, scripts, values];

const grid: ScheduleView = { reading: "a".repeat(64), snapshot: groupedSchedule };
const equipment: ScheduleView = { reading: "b".repeat(64), snapshot: equipmentView };
const VIEWS = [grid, equipment];
const readingBytes = (view: ScheduleView) => ({
  id: view.reading,
  bytes: new TextEncoder().encode(JSON.stringify({ id: view.reading, document: DOC, ...view })),
});

const feedSink = Layer.succeed(FeedDeps, { record: () => Effect.void, consume: () => Effect.void });

/** One host process over `durable`: its own scope, a counted Revit wire, retention of 3 points. */
const boot = (durable: DurableStorage) =>
  Effect.gen(function* () {
    const memory = createInMemoryTestLayer({ serviceName: "j6", durable });
    const exchanges: string[] = [];
    const counted = Layer.effect(
      RevitTransport,
      Effect.gen(function* () {
        const raw = yield* RevitTransport;
        return RevitTransport.of({
          ...raw,
          exchange: (session: string, request: WireRequest) =>
            Effect.suspend(() => {
              exchanges.push(request.path);
              return raw.exchange(session, request);
            }),
        });
      }),
    ).pipe(Layer.provide(memory.layer));
    const scope = yield* Scope.make();
    const ctx = yield* Layer.buildWithScope(
      Layer.mergeAll(
        hostCoreLayer({ history: { maxPointsPerDocument: 3 } }),
        feedSink,
        SpaceRunner.unavailable,
        SpaceStagingInbox.unavailable,
      ).pipe(Layer.provideMerge(Layer.mergeAll(memory.layer, counted))),
      scope,
    );
    return { ctx, exchanges, stop: Scope.close(scope, Exit.void) };
  });

type Host = Effect.Success<ReturnType<typeof boot>>;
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

/** Every live Work, exactly: revision and canonical bytes. */
const liveSnapshot = Effect.gen(function* () {
  const read = yield* WorkRead;
  const out: Record<string, { revision: number; json: string }> = {};
  for (const key of LIVE) {
    const { doc, revision } = yield* read.get(key);
    out[`${key.route}`] = { revision, json: JSON.stringify(doc) };
  }
  return out;
});

const docOf = (view: AlternativeView, key: WorkKey) =>
  view.docs.find((d) => d.key.binding === "document" && d.key.route === key.route)?.doc;

effectTest(
  "J6: three layouts fork from one point, survive restart, pruning and eviction, and adopt atomically by canonical target",
  () =>
    Effect.gen(function* () {
      const durable = makeDurableStorage();
      let host = yield* boot(durable);
      let run = on(host);

      // ── Live design before the decision: fan and duct Work, a script, a crossing pin. ──
      yield* run(put(fans, { fans: { F1: { cfm: 400 } } }));
      yield* run(put(ducts, { runs: { R1: { size: "12x10" } } }));
      yield* run(put(scripts, { source: "route(F1, R1)" }));
      const scene = psc1({});
      const observation = yield* run(observe({ scene }));
      const pin = yield* run(
        saveSpacePin(
          spacePinInputSchema.parse(pinBody(observation.observationId, sha256Hex(scene))),
        ),
      );
      const point = yield* run(
        Effect.gen(function* () {
          return yield* (yield* CheckpointHistory).record(DOC, { kind: "captured" });
        }),
      );

      // ── One type parameter through two views resolves to one owner and six elements. ──
      const fromGrid = resolveCell({ reading: grid.reading, row: 1, column: 1 }, VIEWS);
      const fromEquipment = resolveCell({ reading: equipment.reading, row: 4, column: 1 }, VIEWS);
      if (fromGrid.kind !== "target" || fromEquipment.kind !== "target")
        throw Error("MCA must resolve in both views");
      expect(canonicalTargetKey(fromGrid.target)).toBe(canonicalTargetKey(fromEquipment.target));
      expect(fromGrid.target).toEqual({
        ownerKind: "element-type",
        stableTargetId: "type-svz24",
        parameterId: 9001,
        scope: "type",
      });
      expect(fromGrid.affected).toEqual([...SVZ24_INSTANCES].sort((a, b) => a - b));
      expect(new Set(fromGrid.occurrences.map((o) => o.reading))).toEqual(
        new Set([grid.reading, equipment.reading]),
      );
      // A grouped `<varies>` instance cell and a family lacking the parameter refuse by name.
      expect(resolveCell({ reading: grid.reading, row: 1, column: 3 }, VIEWS)).toMatchObject({
        kind: "refused",
        code: "grouped-varies",
      });
      expect(resolveCell({ reading: grid.reading, row: 3, column: 1 }, VIEWS)).toMatchObject({
        kind: "refused",
        code: "parameter-missing",
      });

      // ── Fork A, B and C from the one point; C names A as its design parent. ──
      const alternatives = (h: Host) =>
        on(h)(
          Effect.gen(function* () {
            return yield* DesignAlternatives;
          }),
        );
      const store = yield* alternatives(host);
      const fork = (name: string, parent?: { alternativeId: string; revision: number }) =>
        run(
          Effect.flatMap(by, (w) =>
            store.fork(
              {
                document: DOC,
                point: point.id,
                name,
                parent,
                readings: VIEWS.map(readingBytes),
                pins: [pin.id],
              },
              w,
            ),
          ),
        );
      const a0 = yield* fork("Layout A");
      const b0 = yield* fork("Layout B");
      const c0 = yield* fork("Layout C", { alternativeId: a0.alternativeId, revision: 0 });
      expect(c0.parent).toEqual({ alternativeId: a0.alternativeId, revision: 0 });
      expect(b0.basePointId).toBe(point.id);
      expect(b0.base.map((b) => b.key.route).sort()).toEqual(["ducts", "fans", "scripts"]);
      expect(yield* Effect.flip(fork("Layout B"))).toMatchObject({
        problem: "alternative.name-taken",
      });
      const revise = (view: AlternativeView, input: Parameters<typeof store.revise>[1]) =>
        run(Effect.flatMap(by, (w) => store.revise(view.alternativeId, input, w)));
      const a1 = yield* revise(a0, {
        expectedRevision: 0,
        work: [{ key: fans, doc: { fans: { F1: { cfm: 450 } } } }],
      });
      let b = yield* revise(b0, {
        expectedRevision: 0,
        work: [{ key: ducts, doc: { runs: { R1: { size: "14x10" } } } }],
        expectedDocument: DOC,
        parameters: [{ target: fromGrid.target, name: fromGrid.name, value: "6.1 A" }],
      });
      const c1 = yield* revise(c0, {
        expectedRevision: 0,
        work: [{ key: fans, doc: { fans: { F1: { cfm: 500 } } } }],
      });
      expect(docOf(c1, fans)).toEqual({ fans: { F1: { cfm: 500 } } });

      // ── B's own edits go past 256 revisions; each one is immutable and retained. ──
      for (let i = 0; i < 300; i++)
        b = yield* revise(b, {
          expectedRevision: b.revision,
          work: [{ key: scripts, doc: { source: `route(F1, R1) // B draft ${i}` } }],
        });
      const bFinal = yield* revise(b, {
        expectedRevision: b.revision,
        work: [{ key: scripts, doc: { source: "route(F1, R1)" } }],
      });
      expect(bFinal.revision).toBe(302);

      // ── Restart: a new host process over the same pe.db and blob bytes. ──
      yield* host.stop;
      host = yield* boot(durable);
      run = on(host);
      const reopened = yield* alternatives(host);
      const listed = yield* run(reopened.list(DOC));
      expect(listed.map((alt) => alt.name).sort()).toEqual(["Layout A", "Layout B", "Layout C"]);
      const bOpen = yield* run(reopened.get(b0.alternativeId));
      expect(bOpen.gaps).toEqual([]);
      expect(docOf(bOpen, ducts)).toEqual({ runs: { R1: { size: "14x10" } } });
      expect(docOf(bOpen, fans)).toEqual({ fans: { F1: { cfm: 400 } } });
      expect(docOf(bOpen, scripts)).toEqual({ source: "route(F1, R1)" });
      expect(yield* run(reopened.get(b0.alternativeId, 0))).toMatchObject({
        revision: 0,
        gaps: [],
      });
      expect(bOpen.evidence.map((e) => e.kind).sort()).toEqual([
        "schedule-reading",
        "schedule-reading",
        "space-pin",
      ]);
      expect((yield* run(reopened.readings(b0.alternativeId))).map((r) => r.id).sort()).toEqual(
        VIEWS.map((v) => v.reading).sort(),
      );

      // ── Live Work moves on: 300 edits prune its undo history; the point itself is pruned. ──
      for (let i = 0; i < 300; i++) yield* run(put(scripts, { source: `live ${i}` }));
      yield* run(put(scripts, { source: "route(F1, R1)" }));
      expect(
        (yield* run(
          Effect.gen(function* () {
            return yield* (yield* WorkRead).history(scripts);
          }),
        )).length,
      ).toBe(256);
      const history = yield* run(
        Effect.gen(function* () {
          return yield* CheckpointHistory;
        }),
      );
      for (let i = 0; i < 3; i++) {
        yield* TestClock.adjust(1);
        yield* run(history.record(DOC, { kind: "captured" }));
      }
      expect(Option.isNone(yield* run(history.at(point.id)))).toBe(true);
      expect(yield* run(reopened.get(b0.alternativeId))).toEqual(bOpen);

      // ── By hand, through the other view: the same target, plus an unrelated instance field. ──
      const notes = resolveCell({ reading: equipment.reading, row: 4, column: 2 }, VIEWS);
      if (notes.kind !== "target") throw Error("Notes must resolve");
      expect(notes.target.scope).toBe("instance");
      const stage = (target: typeof notes.target, name: string | null, value: string) =>
        Effect.gen(function* () {
          const { revision } = yield* (yield* WorkRead).get(values);
          return yield* (yield* WorkWrite).put(
            values,
            {
              patches: [
                { path: ["targets", canonicalTargetKey(target)], value: { target, name, value } },
              ],
              expectedRevision: revision,
            },
            yield* by,
          );
        });
      yield* run(stage(fromEquipment.target, fromEquipment.name, "5.5 A"));
      yield* run(stage(notes.target, notes.name, "check belt"));

      // ── Adopt B: the exact conflict, and not one byte of live Work moved. ──
      const before = yield* run(liveSnapshot);
      const siblings = {
        a: yield* run(reopened.get(a1.alternativeId)),
        c: yield* run(reopened.get(c1.alternativeId)),
      };
      const wire = host.exchanges.length;
      const adopt = (resolutions: Parameters<typeof reopened.adopt>[1]["resolutions"]) =>
        run(
          Effect.flatMap(by, (w) =>
            reopened.adopt(b0.alternativeId, { expectedRevision: 302, resolutions }, w),
          ),
        );
      const refused = yield* adopt([]);
      if (refused.kind !== "conflicts") throw Error("Adoption must expose the conflict");
      expect(refused.conflicts).toHaveLength(1);
      const [conflict] = refused.conflicts;
      expect(conflict).toMatchObject({
        work: values,
        path: ["targets", canonicalTargetKey(fromGrid.target)],
        target: fromGrid.target,
        base: { kind: "absent" },
        chosen: { kind: "value", value: { value: "6.1 A" } },
        current: { kind: "value", value: { value: "5.5 A" } },
      });
      expect(yield* run(liveSnapshot)).toEqual(before);

      // ── Resolve explicitly (take B's value) and retry. ──
      const adopted = yield* adopt([
        {
          work: values,
          path: conflict!.path,
          current: conflict!.current,
          take: { kind: "chosen" },
        },
      ]);
      expect(adopted.kind).toBe("adopted");
      const after = yield* run(liveSnapshot);
      expect(JSON.parse(after.ducts!.json)).toEqual({ runs: { R1: { size: "14x10" } } });
      expect(after.fans).toEqual(before.fans);
      expect(after.scripts).toEqual(before.scripts);
      const live = JSON.parse(after[values.route]!.json) as ParameterValuesDoc;
      expect(stagedAt(grid, 1, 1, live)).toBe("6.1 A");
      expect(stagedAt(equipment, 4, 1, live)).toBe("6.1 A");
      expect(stagedAt(equipment, 1, 1, live)).toBe("6.1 A");
      expect(stagedAt(equipment, 4, 2, live)).toBe("check belt");
      expect(stagedAt(grid, 2, 1, live)).toBeNull();

      // The fork and its siblings stand unchanged; Revit saw nothing.
      const bAfter = yield* run(reopened.get(b0.alternativeId));
      expect({ ...bAfter, adoptions: [] }).toEqual({ ...bOpen, adoptions: [] });
      expect(bAfter.adoptions).toHaveLength(1);
      expect(yield* run(reopened.get(a1.alternativeId))).toEqual(siblings.a);
      expect(yield* run(reopened.get(c1.alternativeId))).toEqual(siblings.c);
      expect(host.exchanges.length).toBe(wire);
      expect(host.exchanges).toEqual([]);
      yield* host.stop;
    }),
  120_000,
);

effectTest("WorkWrite.putAll publishes every Work or none", () =>
  Effect.gen(function* () {
    const host = yield* boot(makeDurableStorage());
    const run = on(host);
    yield* run(put(fans, { fans: ["F-1"] }));
    yield* run(put(ducts, { ducts: ["D-1"] }));
    const before = yield* run(liveSnapshot);
    const putAll = (
      puts: ReadonlyArray<{ key: WorkKey; update: { doc: unknown; expectedRevision: number } }>,
    ) =>
      run(
        Effect.gen(function* () {
          return yield* (yield* WorkWrite).putAll(puts, yield* by);
        }).pipe(Effect.flip),
      );
    const fresh = (key: WorkKey, doc: unknown) =>
      ({ key, update: { doc, expectedRevision: before[key.route]!.revision } }) as const;

    // A stale second Work refuses the whole publication: the first is not written.
    const stale = yield* putAll([
      fresh(fans, { fans: ["F-2"] }),
      { key: ducts, update: { doc: { ducts: ["D-2"] }, expectedRevision: 0 } },
    ]);
    expect(stale.problem).toBe("work.stale");
    expect(yield* run(liveSnapshot)).toEqual(before);

    // A second Work its route refuses (a key that is not its target's) refuses all.
    const badKey = yield* putAll([
      fresh(fans, { fans: ["F-2"] }),
      fresh(values, { targets: { wrong: { target: null, name: null, value: "1" } } }),
    ]);
    expect(badKey.problem).toBe("work.invalid");
    expect(yield* run(liveSnapshot)).toEqual(before);

    // One publication names each Work once.
    const twice = yield* putAll([fresh(fans, { fans: ["F-2"] }), fresh(fans, { fans: ["F-3"] })]);
    expect(twice.problem).toBe("work.invalid");
    expect(yield* run(liveSnapshot)).toEqual(before);
    yield* host.stop;
  }),
);

effectTest(
  "J6 design parent: a child forks only from its parent's point, and adoption keeps later hand edits",
  () =>
    Effect.gen(function* () {
      const host = yield* boot(makeDurableStorage());
      const run = on(host);
      const store = yield* run(
        Effect.gen(function* () {
          return yield* DesignAlternatives;
        }),
      );
      const record = run(
        Effect.gen(function* () {
          return yield* (yield* CheckpointHistory).record(DOC, { kind: "captured" });
        }),
      );
      const fork = (
        name: string,
        point: string,
        parent?: { alternativeId: string; revision: number },
      ) =>
        run(
          Effect.flatMap(by, (w) =>
            store.fork({ document: DOC, point, name, parent, readings: [], pins: [] }, w),
          ),
        );

      yield* run(put(fans, { fans: { F1: { cfm: 400 } } }));
      yield* run(put(ducts, { runs: { R1: { size: "12x10" } } }));
      const p1 = yield* record;
      const a = yield* fork("A", p1.id);
      yield* run(
        Effect.flatMap(by, (w) =>
          store.revise(
            a.alternativeId,
            {
              expectedRevision: 0,
              work: [{ key: ducts, doc: { runs: { R1: { size: "14x10" } } } }],
            },
            w,
          ),
        ),
      );
      // A hand edit after P1, captured by P2.
      yield* TestClock.adjust(10);
      yield* run(put(fans, { fans: { F1: { cfm: 999 } } }));
      const p2 = yield* record;

      // A child on another point than its parent's is unrepresentable: refused, nothing stored.
      const mismatch = yield* Effect.flip(
        fork("C", p2.id, { alternativeId: a.alternativeId, revision: 1 }),
      );
      expect(mismatch).toMatchObject({ problem: "alternative.parent-base", status: 409 });
      expect((yield* run(store.list(DOC))).map((alt) => alt.name)).toEqual(["A"]);

      // On the parent's point, the child shares the parent's base and adopts only design edits.
      const c = yield* fork("C", p1.id, { alternativeId: a.alternativeId, revision: 1 });
      expect(c.basePointId).toBe(p1.id);
      expect(c.base).toEqual((yield* run(store.get(a.alternativeId))).base);
      const adopted = yield* run(
        Effect.flatMap(by, (w) =>
          store.adopt(c.alternativeId, { expectedRevision: 0, resolutions: [] }, w),
        ),
      );
      expect(adopted.kind).toBe("adopted");
      const after = yield* run(liveSnapshot);
      expect(JSON.parse(after.fans!.json)).toEqual({ fans: { F1: { cfm: 999 } } });
      expect(JSON.parse(after.ducts!.json)).toEqual({ runs: { R1: { size: "14x10" } } });
      yield* host.stop;
    }),
);

for (const kind of ["nothing-to-adopt", "adopted", "adopted-with-skips"] as const) {
  effectTest(`owner-preland-6: ${kind} publishes only changed Work and keeps the proposals`, () =>
    Effect.gen(function* () {
      const host = yield* boot(makeDurableStorage());
      yield* Effect.addFinalizer(() => host.stop);
      const run = on(host);
      const store = Context.get(host.ctx, DesignAlternatives);
      const user = yield* run(by);
      const point = yield* run(
        Context.get(host.ctx, CheckpointHistory).record(DOC, { kind: "captured" }),
      );
      const { alternativeId } = yield* run(
        store.fork({ document: DOC, point: point.id, name: kind, pins: [], readings: [] }, user),
      );
      const proposal = bindWork(SPACE_PROPOSALS_ROUTE, DOC);
      const edits =
        kind === "adopted"
          ? []
          : ["duct", "pipe"].map((id) => ({
              id,
              kind: "remove",
              subject: { placement: { hostDocumentKey: DOC }, uniqueId: id },
            }));
      const skipped = edits.map(({ id }) => ({ id, reason: "spatial-proposal" }));
      const doc = { fans: { F1: { cfm: 400 } } };
      const work = kind !== "nothing-to-adopt";
      yield* run(
        store.revise(
          alternativeId,
          {
            expectedRevision: 0,
            work: [...(work ? [{ key: fans, doc }] : []), { key: proposal, doc: { edits } }],
          },
          user,
        ),
      );
      const adopt = () =>
        run(store.adopt(alternativeId, { expectedRevision: 1, resolutions: [] }, user));
      const published = work ? [{ key: fans, revision: 1 }] : [];
      expect(yield* adopt()).toEqual({
        kind,
        alternative: { alternativeId, revision: 1 },
        published,
        skipped,
      });
      expect(yield* adopt()).toMatchObject({ kind: "nothing-to-adopt", published: [], skipped });
      const retained = yield* run(store.get(alternativeId));
      expect(retained.adoptions).toMatchObject(
        work ? [{ kind, published, skipped, revision: 1 }] : [],
      );
      expect(docOf(retained, proposal)).toEqual({ edits });
      expect((yield* run(liveSnapshot)).fans?.revision).toBe(work ? 1 : 0);
      expect(host.exchanges).toEqual([]);
    }),
  );
}
