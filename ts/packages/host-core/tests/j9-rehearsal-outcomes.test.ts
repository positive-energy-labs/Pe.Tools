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
 *   History never keeps a rehearsed answer and a later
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
  type AdmittedRehearsal,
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
import { BASIS, KEY, observe, snapshotAt } from "./space-pin-fixtures.ts";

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
          return {
            snapshot: files?.snapshot ?? null,
            chunks: new Map(),
            scene: files?.scene ?? null,
          };
        }),
    }),
  );
  /** A region captured inside the rehearsal group: same opening, a later (opaque) revision. */
  const stage = (revision: number) => {
    const token = crypto.randomUUID().replaceAll("-", "");
    const captured = snapshotAt({ ...BASIS, revision }, "2026-12-17T09:00:00Z");
    const trial = { elementId: 900, subjectUniqueId: TRIAL_DUCT, outcome: "empty", reason: "none" };
    const snapshot = encoder.encode(
      JSON.stringify({
        ...captured,
        observationId: token,
        sources: [{ ...captured.sources[0], elements: [trial] }],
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
  openingFence: BASIS.fence,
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

      // ── A confirmed rehearsal of A@1 with its changed region: bytes before their link. ──
      const region = staging.stage(7);
      const r1Raw = outcome(a1, RECIPE_A, { region });
      const r1 = yield* run(ingestRehearsalOutcome(admittedOf(r1Raw), r1Raw));
      expect(staging.pending()).toBe(0);
      expect(r1).toMatchObject({ state: "confirmed", claimed: "confirmed" });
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
      expect(r1.createdUniqueIds).toEqual([TRIAL_DUCT]);
      const bare = yield* store.record({
        ...r1Record,
        run: crypto.randomUUID(),
        alternative: { id: a0.alternativeId, revision: 0 },
        inputs: [],
      });
      for (const observationId of ["f".repeat(64), observed.observationId, r1.observationId!])
        expect(yield* Effect.flip(store.attachRegion(bare.run, observationId))).toMatchObject({
          problem: "rehearsal.invalid",
          status: 409,
        });
      expect(yield* store.attachRegion(r1.run, r1.observationId!)).toEqual(r1);
      // One row per run: the identical outcome answers the stored row, another is a conflict.
      expect(yield* store.record(r1Record)).toEqual(r1);
      expect(yield* Effect.flip(store.record({ ...r1Record, state: "cancelled" }))).toMatchObject({
        problem: "rehearsal.conflict",
      });
      expect(yield* Effect.flip(store.record({ ...r1Record, createdUniqueIds: [] }))).toMatchObject(
        { problem: "rehearsal.conflict" },
      );

      // ── Uncertain restoration is an incident: kept, surfaced, never the answer. ──
      const r2Raw = outcome(a1, RECIPE_A, {
        restoration: {
          opened: true,
          revisionBefore: 7,
          revisionAfter: 11,
          opaque: true,
          rollbackSucceeded: true,
          confirmed: false,
          residue: [{ elementId: 977365, uniqueId: null, kind: "still-present", detail: "Duct" }],
          checksPerformed: ["rollback-status", "document-dirty-state"],
        },
      });
      const r2 = yield* run(ingestRehearsalOutcome(admittedOf(r2Raw), r2Raw));
      expect(r2).toMatchObject({ state: "incident", claimed: "confirmed" });
      // The standing names residue by kind and UniqueId, never by a bare ElementId.
      expect(r2.reason).toContain("still-present");
      expect(r2.reason).not.toContain("977365");
      // A confirmed claim without real restoration evidence is an incident too: no group opened, a
      // rollback not proven, or no check for residual added elements.
      const certain = outcome(a1, RECIPE_A).restoration;
      for (const [restoration, doubt] of [
        [{ ...certain, opened: false }, "no rehearsal group opened"],
        [{ ...certain, rollbackSucceeded: null }, "rollback not proven"],
        [
          {
            ...certain,
            checksPerformed: certain.checksPerformed.filter((c) => c !== "added-absent"),
          },
          "no added-absent check",
        ],
      ] as const) {
        const doubtedRaw = outcome(a1, RECIPE_A, { restoration, createdUniqueIds: [] });
        const doubted = yield* run(ingestRehearsalOutcome(admittedOf(doubtedRaw), doubtedRaw));
        expect([doubted.state, doubted.claimed, doubted.reason]).toEqual([
          "incident",
          "confirmed",
          `Revit reported confirmed with uncertain restoration: ${doubt}.`,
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

        const work = yield* (yield* WorkRead).get(fans);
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
        state: "refused",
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
        createdUniqueIds: [TRIAL_DUCT],
        observationId: null,
      });
      expect([staging.pending(), yield* observations.committedThrough]).toEqual([0, strays]);

      // CE-4a: restoration Revit could not prove is an incident whatever state it claimed.
      for (const [claimed, restoration, doubt] of [
        [
          "cancelled",
          failedRollback,
          `rollback failed, rollback-failed ${TRIAL_DUCT}, restoration not confirmed`,
        ],
        ["cancelled", { ...certain, rollbackSucceeded: null }, "rollback not proven"],
        [
          "refused",
          { ...unopened, residue: failedRollback.residue },
          `rollback-failed ${TRIAL_DUCT}`,
        ],
      ] as const) {
        const raw = outcome(a0, RECIPE_B, { state: claimed, restoration });
        const kept = yield* run(ingestRehearsalOutcome(admittedOf(raw), raw));
        expect([kept.state, kept.claimed, kept.reason]).toEqual([
          "incident",
          claimed,
          `Revit reported ${claimed} with uncertain restoration: ${doubt}.`,
        ]);
      }
      // A cancel whose rollback Revit proved stays a cancel.
      const cancelledRaw = outcome(a0, RECIPE_B, { state: "cancelled" });
      const cancelled = yield* run(ingestRehearsalOutcome(admittedOf(cancelledRaw), cancelledRaw));
      expect(cancelled.state).toBe("cancelled");

      // Residue alone contradicts success. Cancellation after opening also owes every check.
      for (const [state, restoration] of [
        ["confirmed", { ...certain, residue: failedRollback.residue }],
        [
          "cancelled",
          {
            ...certain,
            checksPerformed: certain.checksPerformed.filter((c) => c !== "document-dirty-state"),
          },
        ],
      ] as const) {
        const raw = outcome(a0, RECIPE_B, { state, restoration });
        const kept = yield* run(ingestRehearsalOutcome(admittedOf(raw), raw));
        expect([kept.claimed, kept.state]).toEqual([state, "incident"]);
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

effectTest("J9: a contradictory binding never becomes rehearsal history across restart", () =>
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
      openingFence: BASIS.fence,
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
      expect(failure.message).toContain(check.field);
      expect(Option.isNone(yield* store.get(runId))).toBe(true);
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
    yield* host.stop;
    host = yield* boot(durable, staging);
    run = on(host);
    const reopened = yield* run(RehearsalOutcomes);
    for (const id of recordedIds) expect(Option.isNone(yield* reopened.get(id))).toBe(true);
    yield* host.stop;
  }),
);
