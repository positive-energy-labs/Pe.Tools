/**
 * J9 · Learn from rehearsal, host half, on the real composed host (`hostCoreLayer`) over `:memory:`
 * pe.db with its production migrations and a durable blob store reopened by the next boot. No mocks:
 * the staging inbox is a Layer-swapped producer holding the bytes Revit would stage, the journal is
 * the real one, and every row goes through its real owner.
 *
 * - Store: bytes before references, one row per run, uncertain restoration is an incident that
 *   never answers, the newest confirmed run of the revision answers.
 * - Recipe identity is native's digest: the revision's first kept run pins it, another recipe on
 *   that revision is refused (staged bytes dropped); an edited alternative is a new revision with no
 *   rehearsal, and old runs stay the old revision's history.
 * - Bars: observed lookups (basis, model state, exact ID, point) never return the trial capture;
 *   a write naming a trial UniqueId or the trial observation ID is refused before any row; History
 *   never keeps a rehearsed answer and a later seal never counts the capture. All across restart.
 */
import { bindWork, type DocumentKey, type WorkKey } from "@pe/host-contracts/agent";
import { Cause, Context, Effect, Exit, Layer, Option, Scope } from "effect";
import { expect } from "vite-plus/test";
import {
  ActionJournal,
  CheckpointHistory,
  RequestIdentity,
  defineCommand,
  hostCoreLayer,
  RunRegistry,
  sha256Hex,
  WorkRead,
  WorkWrite,
  writer,
} from "../src/index.ts";
import { SpaceRunner, SpaceStagingInbox } from "../src/contributions.ts";
import { DesignAlternatives, type AlternativeView } from "../src/history/index.ts";
import {
  ingestRehearsalOutcome,
  RehearsalOutcomes,
  revisionInputs,
} from "../src/rehearsal/index.ts";
import { DesignSelectionResolver } from "../src/selection/index.ts";
import { NO_INPUTS, OBSERVED } from "../src/selection/schema.ts";
import { FeedDeps, RevitFleet } from "../src/services.ts";
import { SpaceObservations } from "../src/space/index.ts";
import { effectTest } from "./effect-test.ts";
import {
  createInMemoryTestLayer,
  makeDurableStorage,
  type DurableStorage,
} from "./in-memory-layer.ts";
import { rehearsalOutcome } from "./j9-fixtures.ts";
import { BASIS, KEY, observe, PLACED } from "./space-pin-fixtures.ts";

const DOC = KEY as DocumentKey;
const fans = bindWork("fans", DOC);
const feedSink = Layer.succeed(FeedDeps, { record: () => Effect.void, consume: () => Effect.void });
const encoder = new TextEncoder();
const TRIAL_DUCT = "6f1d2c3b-aaaa-4bbb-8ccc-0123456789ab-000a1b2c";
const REAL_DUCT = "6f1d2c3b-aaaa-4bbb-8ccc-0123456789ab-00000101";

/** What Revit stages for a rehearsal region: files by token, taken once. */
const makeStaging = () => {
  const staged = new Map<string, { snapshot: Uint8Array; scene: Uint8Array | null }>();
  const layer = Layer.succeed(
    SpaceStagingInbox,
    SpaceStagingInbox.of({
      take: (receipt) =>
        Effect.sync(() => {
          const files = staged.get(receipt.token);
          staged.delete(receipt.token);
          return { snapshot: files?.snapshot ?? null, chunks: [], scene: files?.scene ?? null };
        }),
    }),
  );
  /** A region captured inside the rehearsal group: same opening, a later (opaque) revision. */
  const stage = (revision: number) => {
    const token = crypto.randomUUID().replaceAll("-", "");
    const placed = { ...PLACED, revision: { basis: { ...BASIS, revision } } };
    const snapshot = encoder.encode(
      JSON.stringify({
        schemaVersion: 1,
        observationId: token,
        observedAt: "2026-12-17T09:00:00Z",
        ruleVersion: "space-replay/1",
        basis: { hostDocumentKey: KEY, fence: BASIS.fence, revision, sources: [placed] },
        searchedBoxes: [
          {
            box: { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 },
            detail: "mesh",
            rules: {},
            omissions: [],
          },
        ],
        sources: [{ placement: PLACED.placement, elements: [{ subjectUniqueId: TRIAL_DUCT }] }],
        coverage: [],
        chunks: [],
      }),
    );
    staged.set(token, { snapshot, scene: null });
    return {
      token,
      snapshot: { sha256: sha256Hex(snapshot), byteLength: snapshot.byteLength },
      chunks: [],
      scene: null,
    };
  };
  return { layer, stage, pending: () => staged.size };
};

/** The document open in one Revit session at the observed basis: a seal attests its model state. */
const SESSION = "sess-j9";
const docFrame = JSON.stringify({
  incarnationId: BASIS.fence.incarnationId,
  seq: 1,
  documents: [
    {
      openId: BASIS.fence.openId,
      key: KEY,
      source: KEY,
      fence: BASIS.fence,
      title: "J9.rvt",
      path: "/models/J9.rvt",
      isActive: true,
      isFamilyDocument: false,
      changeRevision: BASIS.revision,
      projectHome: null,
    },
  ],
});

const boot = (durable: DurableStorage, staging: ReturnType<typeof makeStaging>) =>
  Effect.gen(function* () {
    const memory = createInMemoryTestLayer({ serviceName: "j9", durable });
    const scope = yield* Scope.make();
    const ctx = yield* Layer.buildWithScope(
      Layer.mergeAll(hostCoreLayer(), feedSink, SpaceRunner.unavailable, staging.layer).pipe(
        Layer.provideMerge(memory.layer),
      ),
      scope,
    );
    yield* memory.controls.revit.addSession({
      sessionId: SESSION,
      process: { id: 4242, startUtcUnixMs: 1_700_000_000_000, instanceId: "inst-j9" },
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
type Host = Effect.Success<ReturnType<typeof boot>>;
const on =
  (host: Host) =>
  <A, E>(effect: Effect.Effect<A, E, any>): Effect.Effect<A, E> =>
    effect.pipe(Effect.provideContext(host.ctx as Context.Context<any>)) as Effect.Effect<A, E>;

const identity = () => ({
  requestId: crypto.randomUUID(),
  caller: { kind: "human", via: "local" } as const,
  readOnly: false,
});
const by = Effect.gen(function* () {
  return yield* writer(identity()).pipe(Effect.provideService(RunRegistry, yield* RunRegistry));
});
const put = (key: WorkKey, doc: unknown) =>
  Effect.gen(function* () {
    const { revision } = yield* (yield* WorkRead).get(key);
    return yield* (yield* WorkWrite).put(key, { doc, expectedRevision: revision }, yield* by);
  });

/** A native outcome for one alternative revision. */
const outcome = (view: AlternativeView, recipeSha256: string, over: Record<string, unknown> = {}) =>
  rehearsalOutcome(
    {
      run: crypto.randomUUID(),
      recipeSha256,
      alternative: { id: view.alternativeId, revision: view.revision },
      documentKey: DOC,
      openingFence: BASIS.fence,
      createdUniqueIds: [TRIAL_DUCT],
    },
    over,
  );

/** The real journal, with a write whose run would reach Revit: counted, never reached when barred. */
const writeNaming = (target: string, reached: { count: number }) =>
  Effect.gen(function* () {
    const id = crypto.randomUUID();
    const journal = yield* ActionJournal;
    const cmd = defineCommand(
      { key: "test.write" },
      {
        bind: () =>
          Effect.succeed({
            prepared: { request: { elements: [{ uniqueId: target, size: "14x10" }] } },
            claims: [],
            consumes: [],
            footprint: [],
          }),
        run: () => Effect.sync(() => void reached.count++).pipe(Effect.as({ result: "written" })),
      },
    );
    const result = yield* Effect.exit(
      journal.execute(cmd, { work: { revision: 1 } }, yield* by, { id, wait: true }),
    );
    const rows = yield* journal
      .read({ id })
      .pipe(Effect.provideService(RequestIdentity, identity()));
    return { result, rows };
  });

effectTest(
  "J9: rehearsal outcomes stay trial evidence, bound to their recipe, across restart",
  () =>
    Effect.gen(function* () {
      const durable = makeDurableStorage();
      const staging = makeStaging();
      let host = yield* boot(durable, staging);
      let run = on(host);

      // ── Observed reality, a point, and alternative A forked from it, then edited once. ──
      yield* run(put(fans, { fans: { F1: { cfm: 400 } } }));
      const observed = yield* run(observe());
      const p0 = yield* run(CheckpointHistory.use((h) => h.record(DOC, { kind: "captured" })));
      const alternatives = yield* run(DesignAlternatives);
      const a0 = yield* run(
        Effect.flatMap(by, (w) =>
          alternatives.fork({ document: DOC, point: p0.id, name: "A", readings: [], pins: [] }, w),
        ),
      );
      const a1 = yield* run(
        Effect.flatMap(by, (w) =>
          alternatives.revise(
            a0.alternativeId,
            { expectedRevision: 0, work: [{ key: fans, doc: { fans: { F1: { cfm: 450 } } } }] },
            w,
          ),
        ),
      );
      // Native digests of the recipe Revit ran: the host never computes or asserts one.
      const RECIPE_A = sha256Hex("native recipe: assign F1 450 cfm");
      const RECIPE_B = sha256Hex("native recipe: assign F1 520 cfm");
      const inputs1 = yield* run(revisionInputs(DOC, { id: a1.alternativeId, revision: 1 }));
      expect(inputs1).toEqual([expect.objectContaining({ key: fans, revision: 1 })]);
      const store = yield* run(RehearsalOutcomes);
      const observations = yield* run(SpaceObservations);

      // ── A confirmed rehearsal of A@1 with its changed region: bytes before the row. ──
      const region = staging.stage(7);
      const r1 = yield* run(ingestRehearsalOutcome(DOC, outcome(a1, RECIPE_A, { region })));
      expect(staging.pending()).toBe(0);
      expect(r1).toMatchObject({ state: "confirmed", claimed: "confirmed", method: "in-place" });
      expect(r1.observationId).toMatch(/^[0-9a-f]{64}$/);
      const trial = Option.getOrThrow(yield* observations.getById(r1.observationId!));
      expect(trial.origin).toEqual({
        kind: "rehearsal",
        run: r1.run,
        recipeSha256: RECIPE_A,
        inputs: inputs1,
      });
      expect((yield* store.ofRevision({ id: a1.alternativeId, revision: 1 })).rehearsal?.run).toBe(
        r1.run,
      );

      // A run never names a capture that is not stored, or one that is not its own trial evidence.
      const { seq: _s, recordedMs: _m, ...r1Record } = r1;
      for (const observationId of ["f".repeat(64), observed.observationId])
        expect(
          yield* Effect.flip(
            store.record({ ...r1Record, run: crypto.randomUUID(), observationId }),
          ),
        ).toMatchObject({ problem: "rehearsal.invalid", status: 409 });
      // One row per run: the identical outcome answers the stored row, another is a conflict.
      expect(yield* store.record(r1Record)).toEqual(r1);
      expect(yield* Effect.flip(store.record({ ...r1Record, state: "cancelled" }))).toMatchObject({
        problem: "rehearsal.conflict",
      });

      // ── Uncertain restoration is an incident: kept, surfaced, never the answer. ──
      const r2 = yield* run(
        ingestRehearsalOutcome(
          DOC,
          outcome(a1, RECIPE_A, {
            restoration: {
              opened: true,
              revisionBefore: 7,
              revisionAfter: 11,
              opaque: true,
              rollbackSucceeded: true,
              confirmed: false,
              residue: [
                { elementId: 977365, uniqueId: null, kind: "still-borrowed", detail: "Duct" },
              ],
              checksPerformed: ["rollback-status", "modified-element-geometry"],
            },
          }),
        ),
      );
      expect(r2).toMatchObject({ state: "incident", claimed: "confirmed" });
      expect(r2.reason).toContain("still-borrowed 977365");
      // A confirmed claim without real restoration evidence is an incident too: no group opened, a
      // rollback not proven, or the modified-element digests never measured.
      const certain = outcome(a1, RECIPE_A).restoration;
      for (const [restoration, doubt] of [
        [{ ...certain, opened: false }, "no rehearsal group opened"],
        [{ ...certain, rollbackSucceeded: null }, "rollback not proven"],
        [
          { ...certain, checksPerformed: ["rollback-status"] },
          "no modified-element-geometry check",
        ],
      ] as const) {
        const doubted = yield* run(
          ingestRehearsalOutcome(DOC, outcome(a1, RECIPE_A, { restoration, createdUniqueIds: [] })),
        );
        expect([doubted.state, doubted.claimed, doubted.reason]).toEqual([
          "incident",
          "confirmed",
          `Revit claimed confirmed with uncertain restoration: ${doubt}.`,
        ]);
      }
      const afterIncident = yield* store.ofRevision({ id: a1.alternativeId, revision: 1 });
      expect(afterIncident.recipeSha256).toBe(RECIPE_A);
      expect(afterIncident.rehearsal?.run).toBe(r1.run);
      expect(afterIncident.runs.map((r) => r.state)).toEqual([
        "incident",
        "incident",
        "incident",
        "incident",
        "confirmed",
      ]);
      expect([afterIncident.runs[3]?.run, afterIncident.runs[4]?.run]).toEqual([r2.run, r1.run]);
      const r3 = yield* run(ingestRehearsalOutcome(DOC, outcome(a1, RECIPE_A)));
      expect((yield* store.ofRevision({ id: a1.alternativeId, revision: 1 })).rehearsal?.run).toBe(
        r3.run,
      );

      // ── Edit the recipe: A@2 has no rehearsal; A@1's runs stay its own history. ──
      const a2 = yield* run(
        Effect.flatMap(by, (w) =>
          alternatives.revise(
            a0.alternativeId,
            { expectedRevision: 1, work: [{ key: fans, doc: { fans: { F1: { cfm: 520 } } } }] },
            w,
          ),
        ),
      );
      const atA2 = yield* store.ofRevision({ id: a2.alternativeId, revision: 2 });
      expect([atA2.recipeSha256, atA2.rehearsal, atA2.runs]).toEqual([null, null, []]);
      // Another recipe run against A@1 is not A@1's rehearsal: refused, its staged bytes dropped,
      // nothing stored. The same recipe on the edited revision A@2 is that revision's own.
      const stale = staging.stage(9);
      const strays = yield* observations.committedThrough;
      expect(
        yield* Effect.flip(
          run(ingestRehearsalOutcome(DOC, outcome(a1, RECIPE_B, { region: stale }))),
        ),
      ).toMatchObject({ problem: "rehearsal.recipe-mismatch", status: 409 });
      expect(staging.pending()).toBe(0);
      expect(yield* observations.committedThrough).toBe(strays);
      const onA2 = yield* run(ingestRehearsalOutcome(DOC, outcome(a2, RECIPE_B)));
      expect((yield* store.ofRevision({ id: a2.alternativeId, revision: 2 })).rehearsal?.run).toBe(
        onA2.run,
      );
      expect((yield* store.ofRevision({ id: a1.alternativeId, revision: 1 })).rehearsal?.run).toBe(
        r3.run,
      );

      // A run that changed nothing reads the observed model state itself (same `basisId`): its capture
      // is still trial evidence. A rehearsed answer offered to History is never kept, so the next seal,
      // whose model state it shares, counts only observed reality.
      const noop = yield* run(
        ingestRehearsalOutcome(
          DOC,
          outcome(a1, RECIPE_A, {
            state: "cancelled",
            region: staging.stage(BASIS.revision),
            createdUniqueIds: [],
          }),
        ),
      );
      const sameState = Option.getOrThrow(yield* observations.getById(noop.observationId!));
      expect(sameState.basisId).toBe(observed.basisId);
      expect(sameState.observationId).not.toBe(observed.observationId);
      yield* run(
        Effect.gen(function* () {
          const history = yield* CheckpointHistory;
          yield* history.keep(
            DOC,
            {
              read: "space.query",
              argsKey: '{"kind":"slice"}',
              answer: {
                value: { provenance: { observationId: noop.observationId } },
                seq: 1,
                deps: [],
                ranOn: { kind: "fixture", name: "j9" },
                evaluation: "rehearsed",
              },
              inputs: NO_INPUTS,
            },
            [],
          );
          yield* history.settled;
        }),
      );
      const p1 = yield* run(CheckpointHistory.use((h) => h.record(DOC, { kind: "captured" })));

      /** Every observed lookup, every bar, on whichever host is up. */
      const checkBars = Effect.gen(function* () {
        const resolver = yield* DesignSelectionResolver;
        const observations = yield* SpaceObservations;
        const trialBasis = { ...BASIS, revision: 7 };
        expect(yield* observations.getByBasis(trialBasis)).toEqual([]);
        expect(yield* observations.getByBasisId(trial.basisId)).toEqual([]);
        const live = yield* resolver.evidence({
          document: DOC,
          selection: {
            target: { kind: "live", basis: trialBasis },
            intent: "live",
            origin: OBSERVED,
          },
          basis: trialBasis,
        });
        expect(live).toMatchObject({ kind: "gap", gap: { kind: "missing-observation" } });
        for (const target of [
          { kind: "live", basis: null },
          { kind: "point", id: p1.id },
        ] as const)
          for (const observationId of [r1.observationId!, noop.observationId!])
            expect(
              yield* Effect.flip(
                resolver.evidence({
                  document: DOC,
                  selection: {
                    target,
                    intent: target.kind === "live" ? "live" : "saved",
                    origin: OBSERVED,
                  },
                  observationId,
                }),
              ),
            ).toMatchObject({ problem: "selection.trial-not-reality", status: 409 });
        // A point sealed after the rehearsal holds observed reality only, and no rehearsed answer.
        const view = Option.getOrThrow(yield* (yield* CheckpointHistory).at(p1.id));
        expect(view.point.basisId).toBe(observed.basisId);
        expect(view.publications.filter((p) => p.read === "space.query")).toEqual([]);
        const atPoint = yield* resolver.evidence({
          document: DOC,
          selection: { target: { kind: "point", id: p1.id }, intent: "saved", origin: OBSERVED },
        });
        expect(atPoint).toMatchObject({ kind: "resolved" });
        if (atPoint.kind === "resolved")
          expect(atPoint.records.map((r) => r.observationId)).toEqual([observed.observationId]);

        // A write naming a trial UniqueId or the trial observation is refused before any row or run.
        const reached = { count: 0 };
        for (const named of [TRIAL_DUCT, `UniqueId:${TRIAL_DUCT}@${DOC}`, r1.observationId!]) {
          const { result, rows } = yield* writeNaming(named, reached);
          expect(Exit.isFailure(result) ? Cause.squash(result.cause) : result).toMatchObject({
            problem: "rehearsal.not-reality",
            status: 409,
          });
          expect(rows).toEqual([]);
        }
        expect(reached.count).toBe(0);
        // Reality still writes.
        const real = yield* writeNaming(REAL_DUCT, reached);
        expect(Exit.isSuccess(real.result)).toBe(true);
        expect(reached.count).toBe(1);
      });
      yield* run(checkBars);

      // ── Restart over the same pe.db and blobs: everything above, identically. ──
      const before = yield* store.ofRevision({ id: a1.alternativeId, revision: 1 });
      yield* host.stop;
      host = yield* boot(durable, staging);
      run = on(host);
      const reopened = yield* run(RehearsalOutcomes);
      expect(yield* reopened.ofRevision({ id: a1.alternativeId, revision: 1 })).toEqual(before);
      expect(Option.getOrThrow(yield* reopened.get(r2.run)).state).toBe("incident");
      yield* run(
        Effect.gen(function* () {
          const reobserved = yield* SpaceObservations;
          expect(yield* reobserved.getByBasisId(trial.basisId)).toEqual([]);
        }),
      );
      yield* run(checkBars);
      yield* host.stop;
    }),
);
