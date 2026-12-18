/**
 * J9 · Learn from rehearsal, host half, on the real composed host (`hostCoreLayer`) over `:memory:`
 * pe.db with its production migrations and a durable blob store reopened by the next boot. No mocks:
 * the staging inbox is a Layer-swapped producer holding the bytes Revit would stage, the journal is
 * the real one, and every row goes through its real owner.
 *
 * - Store: the run before its region, bytes before references, one row per run, uncertain
 *   restoration is an incident in any state and never answers, the newest confirmed run of the
 *   revision answers, and only a confirmed run keeps a region.
 * - Recipe identity is native's digest: the revision's first run that opened pins it (a refused
 *   run pins nothing); another recipe on that revision is kept but never confirmed for it, its
 *   caller refused (staged bytes dropped); an edited alternative is a new revision with no
 *   rehearsal, and old runs stay the old revision's history.
 * - Bars: observed lookups (basis, model state, exact ID, point) never return the trial capture;
 *   live Work naming a trial identity is refused; History never keeps a rehearsed answer and a later
 *   seal never counts the capture. All across restart.
 */
import { bindWork, type WorkKey } from "@pe/host-contracts/agent";
import { Context, Effect, Exit, Layer, Option, Scope } from "effect";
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
import {
  ingestRehearsalOutcome,
  RehearsalOutcomes,
  revisionInputs,
  trialIdentity,
  type AdmittedRehearsal,
  type SavedFileIdentity,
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

const DOC = KEY;
const fans = bindWork("fans", DOC);
const feedSink = Layer.succeed(FeedDeps, { record: () => Effect.void, consume: () => Effect.void });
const encoder = new TextEncoder();
const TRIAL_DUCT = "6f1d2c3b-aaaa-4bbb-8ccc-0123456789ab-000a1b2c";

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
  /** Revit staged bytes that are not a snapshot. */
  const corrupt = (token: string) =>
    staged.set(token, { snapshot: encoder.encode("not a snapshot"), scene: null });
  return { layer, stage, corrupt, pending: () => staged.size };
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
      // SDK `LiveDocument.Hosts`: a session document, loading no links (its captures read none).
      hosts: [],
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

/** Admitted session binding matching an outcome built by `outcome(...)`. */
const admittedOf = (
  raw: ReturnType<typeof outcome>,
  recipeSha256: string | null = null,
): AdmittedRehearsal => ({
  run: raw.run,
  document: DOC,
  alternative: raw.alternative,
  recipeSha256,
  execution: { kind: "session", openingFence: BASIS.fence },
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
      const r1Raw = outcome(a1, RECIPE_A, { region });
      const r1 = yield* run(ingestRehearsalOutcome(admittedOf(r1Raw), r1Raw));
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

      // A run never names a capture that is not stored, or one that is not its own trial evidence;
      // it names its own once.
      const { seq: _s, recordedMs: _m, observationId: _o, ...r1Record } = r1;
      // The row is spelled; the bare created set is its private column, kept beside it.
      const r1Created = Option.getOrThrow(yield* store.trialElements(r1.run));
      expect(r1Created).toEqual({ uniqueIds: [TRIAL_DUCT], elementIds: [] });
      expect(r1.createdUniqueIds).toEqual([trialIdentity(r1.run, TRIAL_DUCT)]);
      expect(JSON.stringify(r1).replace(/trial:[^"\s]+/g, "")).not.toContain(TRIAL_DUCT);
      const bare = yield* store.record(
        {
          ...r1Record,
          run: crypto.randomUUID(),
          alternative: { id: a0.alternativeId, revision: 0 },
          inputs: [],
        },
        r1Created,
      );
      for (const observationId of ["f".repeat(64), observed.observationId, r1.observationId!])
        expect(yield* Effect.flip(store.attachRegion(bare.run.run, observationId))).toMatchObject({
          problem: "rehearsal.invalid",
          status: 409,
        });
      expect(yield* store.attachRegion(r1.run, r1.observationId!)).toEqual(r1);
      // One row per run: the identical outcome answers the stored row, another is a conflict.
      expect(yield* store.record(r1Record, r1Created)).toEqual({ run: r1, mismatch: null });
      expect(
        yield* Effect.flip(store.record({ ...r1Record, state: "cancelled" }, r1Created)),
      ).toMatchObject({ problem: "rehearsal.conflict" });
      expect(
        yield* Effect.flip(store.record(r1Record, { uniqueIds: [], elementIds: [] })),
      ).toMatchObject({ problem: "rehearsal.conflict" });

      // ── Uncertain restoration is an incident: kept, surfaced, never the answer. ──
      const r2Raw = outcome(a1, RECIPE_A, {
        restoration: {
          opened: true,
          revisionBefore: 7,
          revisionAfter: 11,
          opaque: true,
          rollbackSucceeded: true,
          confirmed: false,
          residue: [{ elementId: 977365, uniqueId: null, kind: "still-borrowed", detail: "Duct" }],
          checksPerformed: ["rollback-status", "modified-element-geometry"],
        },
      });
      const r2 = yield* run(ingestRehearsalOutcome(admittedOf(r2Raw), r2Raw));
      expect(r2).toMatchObject({ state: "incident", claimed: "confirmed" });
      // The standing names residue by kind and UniqueId, never by a bare ElementId.
      expect(r2.reason).toContain("still-borrowed");
      expect(r2.reason).not.toContain("977365");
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
        const doubtedRaw = outcome(a1, RECIPE_A, { restoration, createdUniqueIds: [] });
        const doubted = yield* run(ingestRehearsalOutcome(admittedOf(doubtedRaw), doubtedRaw));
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
      const r3Raw = outcome(a1, RECIPE_A);
      const r3 = yield* run(ingestRehearsalOutcome(admittedOf(r3Raw), r3Raw));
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
      // Another recipe run against A@1 is not A@1's rehearsal: kept as refused, its caller refused,
      // its staged bytes dropped. The same recipe on the edited revision A@2 is that revision's own.
      const stale = staging.stage(9);
      const strays = yield* observations.committedThrough;
      const offRecipe = outcome(a1, RECIPE_B, { region: stale });
      expect(
        yield* Effect.flip(run(ingestRehearsalOutcome(admittedOf(offRecipe), offRecipe))),
      ).toMatchObject({
        problem: "rehearsal.recipe-mismatch",
        status: 409,
      });
      expect(staging.pending()).toBe(0);
      expect(yield* observations.committedThrough).toBe(strays);
      expect(Option.getOrThrow(yield* store.get(offRecipe.run))).toMatchObject({
        state: "refused",
        claimed: "confirmed",
        observationId: null,
      });
      const onA2Raw = outcome(a2, RECIPE_B);
      const onA2 = yield* run(ingestRehearsalOutcome(admittedOf(onA2Raw), onA2Raw));
      expect((yield* store.ofRevision({ id: a2.alternativeId, revision: 2 })).rehearsal?.run).toBe(
        onA2.run,
      );
      expect((yield* store.ofRevision({ id: a1.alternativeId, revision: 1 })).rehearsal?.run).toBe(
        r3.run,
      );

      // A run that changed nothing reads the observed model state itself (same `basisId`): its capture
      // is still trial evidence. A rehearsed answer offered to History is never kept, so the next seal,
      // whose model state it shares, counts only observed reality.
      const noopRaw = outcome(a1, RECIPE_A, {
        region: staging.stage(BASIS.revision),
        createdUniqueIds: [],
      });
      const noop = yield* run(ingestRehearsalOutcome(admittedOf(noopRaw), noopRaw));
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

        // Live Work naming a created element in its trial spelling (whole, embedded, any case) is
        // refused, and nothing is written; Work citing the trial observation ID is not (reads
        // isolate it already).
        const work = yield* (yield* WorkRead).get(fans);
        const asHanded = trialIdentity(r1.run, TRIAL_DUCT);
        for (const named of [
          asHanded,
          `UniqueId:${asHanded.toUpperCase()}@${DOC}`,
          trialIdentity(r1.run, 0x000a1b2c),
        ]) {
          const refusal = yield* Effect.flip(
            put(fans, { fans: { F1: { cfm: 400, duct: named } } }),
          );
          expect(refusal).toMatchObject({ problem: "rehearsal.not-reality", status: 409 });
        }
        expect((yield* (yield* WorkRead).get(fans)).revision).toBe(work.revision);
        const cited = yield* put(fans, {
          fans: { F1: { cfm: 400, seen: r1.observationId, at: crypto.randomUUID() } },
        });
        expect(cited.revision).toBe(work.revision + 1);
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

effectTest(
  "J9: standing, recipe pin and the run before its region (review counterexamples CE-3, CE-4)",
  () =>
    Effect.gen(function* () {
      const staging = makeStaging();
      const host = yield* boot(makeDurableStorage(), staging);
      const run = on(host);
      const p0 = yield* run(CheckpointHistory.use((h) => h.record(DOC, { kind: "captured" })));
      const a0 = yield* run(
        Effect.flatMap(by, (w) =>
          Effect.flatMap(DesignAlternatives, (alternatives) =>
            alternatives.fork(
              { document: DOC, point: p0.id, name: "Hold", readings: [], pins: [] },
              w,
            ),
          ),
        ),
      );
      const store = yield* run(RehearsalOutcomes);
      const observations = yield* run(SpaceObservations);
      const RECIPE_A = sha256Hex("native recipe: optionCount 0");
      const RECIPE_B = sha256Hex("native recipe: optionCount 1");
      const certain = outcome(a0, RECIPE_A).restoration;
      const unopened = {
        ...certain,
        opened: false,
        rollbackSucceeded: null,
        confirmed: false,
        checksPerformed: ["not-opened"],
      };

      // CE-3a: a refused first run opened nothing, so it pins nothing; a valid recipe still runs.
      const refusedFirstRaw = outcome(a0, RECIPE_A, {
        method: null,
        state: "refused",
        route: { kind: "refused", reason: "invalid-option-count", detail: "optionCount=0" },
        restoration: unopened,
        systems: [],
        createdUniqueIds: [],
      });
      const refusedFirst = yield* run(
        ingestRehearsalOutcome(admittedOf(refusedFirstRaw), refusedFirstRaw),
      );
      expect(refusedFirst.state).toBe("refused");
      expect((yield* store.ofRevision({ id: a0.alternativeId, revision: 0 })).recipeSha256).toBe(
        null,
      );
      const validRaw = outcome(a0, RECIPE_B);
      const valid = yield* run(ingestRehearsalOutcome(admittedOf(validRaw), validRaw));
      expect(valid.state).toBe("confirmed");
      expect((yield* store.ofRevision({ id: a0.alternativeId, revision: 0 })).recipeSha256).toBe(
        RECIPE_B,
      );

      // CE-3b: another recipe's restoration incident on the pinned revision is kept, created
      // elements and all, before its caller is refused; its staged region is dropped.
      const failedRollback = {
        ...certain,
        rollbackSucceeded: false,
        confirmed: false,
        residue: [
          { elementId: 777, uniqueId: TRIAL_DUCT, kind: "rollback-failed", detail: "failed" },
        ],
      };
      const offRecipe = outcome(a0, RECIPE_A, {
        state: "incident",
        restoration: failedRollback,
        region: staging.stage(9),
        reason: "Rollback failed",
      });
      const strays = yield* observations.committedThrough;
      expect(
        yield* Effect.flip(run(ingestRehearsalOutcome(admittedOf(offRecipe), offRecipe))),
      ).toMatchObject({
        problem: "rehearsal.recipe-mismatch",
        status: 409,
      });
      expect(Option.getOrThrow(yield* store.get(offRecipe.run))).toMatchObject({
        state: "incident",
        recipeSha256: RECIPE_A,
        createdUniqueIds: [trialIdentity(offRecipe.run, TRIAL_DUCT)],
        observationId: null,
      });
      expect([staging.pending(), yield* observations.committedThrough]).toEqual([0, strays]);

      // CE-4a: restoration Revit could not prove is an incident whatever state it claimed.
      for (const [claimed, restoration, doubt] of [
        ["cancelled", failedRollback, `rollback failed, rollback-failed ${TRIAL_DUCT}`],
        ["cancelled", { ...certain, rollbackSucceeded: null }, "rollback not proven"],
        [
          "refused",
          { ...unopened, residue: failedRollback.residue },
          `rollback-failed ${TRIAL_DUCT}`,
        ],
      ] as const) {
        const raw = outcome(a0, RECIPE_B, { state: claimed, restoration });
        const kept = yield* run(ingestRehearsalOutcome(admittedOf(raw), raw));
        // The reason is built from the spelled outcome: a created element only in its trial spelling.
        expect([kept.state, kept.claimed, kept.reason]).toEqual([
          "incident",
          claimed,
          `Revit reported ${claimed} with uncertain restoration: ${doubt.replace(TRIAL_DUCT, trialIdentity(kept.run, TRIAL_DUCT))}.`,
        ]);
      }
      // A cancel whose rollback Revit proved stays a cancel.
      const cancelledRaw = outcome(a0, RECIPE_B, { state: "cancelled" });
      const cancelled = yield* run(ingestRehearsalOutcome(admittedOf(cancelledRaw), cancelledRaw));
      expect(cancelled.state).toBe("cancelled");

      // CE-4b: a confirmed claim with no method, or with a refused route, is not confirmed.
      for (const [over, doubt] of [
        [{ method: null }, "no method ran"],
        [
          { route: { kind: "refused", method: null, reason: "document-modifiable" } },
          "route refused (document-modifiable)",
        ],
      ] as const) {
        const raw = outcome(a0, RECIPE_B, over);
        const kept = yield* run(ingestRehearsalOutcome(admittedOf(raw), raw));
        expect([kept.state, kept.reason]).toEqual([
          "incident",
          `Revit claimed confirmed with uncertain restoration: ${doubt}.`,
        ]);
      }

      // CE-4c: an incident's staged region (picture included) is dropped, never published.
      const doubted = outcome(a0, RECIPE_B, {
        restoration: { ...certain, confirmed: false },
        region: staging.stage(11),
      });
      const before = yield* observations.committedThrough;
      const incident = yield* run(ingestRehearsalOutcome(admittedOf(doubted), doubted));
      expect([incident.state, incident.observationId]).toEqual(["incident", null]);
      expect([staging.pending(), yield* observations.committedThrough]).toEqual([0, before]);

      // The run before its region: when publishing the region fails, the confirmed run is already
      // kept (without a region), so a crash between the two never loses the run.
      const unreadable = staging.stage(12);
      staging.corrupt(unreadable.token);
      const confirmed = outcome(a0, RECIPE_B, { region: unreadable });
      expect(
        yield* Effect.flip(run(ingestRehearsalOutcome(admittedOf(confirmed), confirmed))),
      ).toMatchObject({
        problem: "native.staging",
      });
      expect(Option.getOrThrow(yield* store.get(confirmed.run))).toMatchObject({
        state: "confirmed",
        observationId: null,
      });
      yield* host.stop;
    }),
);

effectTest(
  "J9: admitted binding verification quarantines contradictions across restart and detached runs require savedFile",
  () =>
    Effect.gen(function* () {
      const durable = makeDurableStorage();
      const staging = makeStaging();
      let host = yield* boot(durable, staging);
      let run = on(host);

      const p0 = yield* run(CheckpointHistory.use((h) => h.record(DOC, { kind: "captured" })));
      const alternatives = yield* run(DesignAlternatives);
      const a0 = yield* run(
        Effect.flatMap(by, (w) =>
          alternatives.fork({ document: DOC, point: p0.id, name: "A", readings: [], pins: [] }, w),
        ),
      );
      const b0 = yield* run(
        Effect.flatMap(by, (w) =>
          alternatives.fork({ document: DOC, point: p0.id, name: "B", readings: [], pins: [] }, w),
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
      const store = yield* run(RehearsalOutcomes);
      const RECIPE_A = sha256Hex("host-core-recipe-a");
      const RECIPE_B = sha256Hex("host-core-recipe-b");

      // Every single admitted field verified independently before pinning or storing.
      const admittedBase = (runId: string): AdmittedRehearsal => ({
        run: runId,
        document: DOC,
        alternative: { id: a0.alternativeId, revision: 0 },
        recipeSha256: RECIPE_A,
        execution: { kind: "session", openingFence: BASIS.fence },
      });
      const checks: ReadonlyArray<{
        readonly field: string;
        readonly reply: (runId: string) => Record<string, unknown>;
      }> = [
        {
          field: "run",
          reply: () => outcome(a0, RECIPE_A, { region: staging.stage(1) }),
        },
        {
          field: "alternative",
          reply: (runId) => outcome(b0, RECIPE_A, { run: runId, region: staging.stage(2) }),
        },
        {
          field: "revision",
          reply: (runId) => outcome(a1, RECIPE_A, { run: runId, region: staging.stage(3) }),
        },
        {
          field: "document",
          reply: (runId) =>
            outcome(a0, RECIPE_A, {
              run: runId,
              documentKey: "doc-foreign",
              region: staging.stage(4),
            }),
        },
        {
          field: "opening",
          reply: (runId) =>
            outcome(a0, RECIPE_A, {
              run: runId,
              openingFence: { ...BASIS.fence, keyEpoch: BASIS.fence.keyEpoch + 1 },
              region: staging.stage(5),
            }),
        },
        {
          field: "recipe",
          reply: (runId) => outcome(a0, RECIPE_B, { run: runId, region: staging.stage(6) }),
        },
      ];
      const recordedIds: string[] = [];
      for (const check of checks) {
        const runId = crypto.randomUUID();
        recordedIds.push(runId);
        const failure = yield* Effect.flip(
          run(ingestRehearsalOutcome(admittedBase(runId), check.reply(runId))),
        );
        expect(failure).toMatchObject({ problem: "rehearsal.binding-mismatch", status: 409 });
        expect(staging.pending()).toBe(0);
        const incident = Option.getOrThrow(yield* store.getIncident(runId));
        expect(incident.mismatches.map((m) => m.field)).toEqual([check.field]);
      }
      // Zero pins and zero rehearsal runs for both A@0 and B@0.
      expect(yield* store.ofRevision({ id: a0.alternativeId, revision: 0 })).toMatchObject({
        recipeSha256: null,
        rehearsal: null,
        runs: [],
      });
      expect(yield* store.ofRevision({ id: b0.alternativeId, revision: 0 })).toMatchObject({
        recipeSha256: null,
        rehearsal: null,
        runs: [],
      });
      expect((yield* store.incidentsOf({ id: a0.alternativeId, revision: 0 })).length).toBe(
        checks.length,
      );

      // Detached worker run records durable savedFile provenance; store rejects detached-worker without it.
      const savedFile: SavedFileIdentity = {
        path: "/models/Chadds.rvt",
        year: 2026,
        sizeBytes: 4096,
        mtimeMs: 1_700_000_000_123,
        sha256: sha256Hex("saved-rvt-bytes-v1"),
      };
      const detachedRaw = outcome(a0, RECIPE_A, {
        documentKey: "doc-detached-copy",
        openingFence: { incarnationId: "inc-w", openId: "open-w", keyEpoch: 1 },
      });
      const detached = yield* run(
        ingestRehearsalOutcome(
          {
            run: detachedRaw.run,
            document: DOC,
            alternative: { id: a0.alternativeId, revision: 0 },
            recipeSha256: RECIPE_A,
            execution: { kind: "worker", savedFile },
          },
          detachedRaw,
        ),
      );
      expect(detached.method).toBe("detached-worker");
      expect(detached.savedFile).toEqual(savedFile);

      const { seq: _s, recordedMs: _m, observationId: _o, ...detachedRec } = detached;
      expect(
        yield* Effect.flip(
          store.record(
            { ...detachedRec, run: crypto.randomUUID(), savedFile: null },
            { uniqueIds: [], elementIds: [] },
          ),
        ),
      ).toMatchObject({ problem: "rehearsal.invalid", status: 400 });

      // Restart preserves both the quarantined incidents and the detached savedFile provenance.
      yield* host.stop;
      host = yield* boot(durable, staging);
      run = on(host);
      const reopened = yield* run(RehearsalOutcomes);
      expect((yield* reopened.incidentsOf({ id: a0.alternativeId, revision: 0 })).length).toBe(
        checks.length,
      );
      for (const id of recordedIds)
        expect(Option.isSome(yield* reopened.getIncident(id))).toBe(true);
      expect(Option.getOrThrow(yield* reopened.get(detached.run)).savedFile).toEqual(savedFile);
      yield* host.stop;
    }),
);
