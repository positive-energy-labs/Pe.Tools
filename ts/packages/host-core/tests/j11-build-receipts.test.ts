import { documentKeySchema, type DocumentKey } from "@pe/host-contracts/agent";
import type { PlacementBuild } from "@pe/host-contracts/generated";
import { Effect, Layer, Option } from "effect";
import { expect } from "vite-plus/test";
import {
  BuildReceipts,
  compareBuildToRehearsal,
  hostCoreLayer,
  SpaceObservations,
  type BuildRecord,
} from "../src/index.ts";
import { RehearsalOutcomes, trialIdentity } from "../src/rehearsal/index.ts";
import { decodeRehearsalOutcome } from "../src/rehearsal/outcome.ts";
import { spelledOutcome } from "../src/rehearsal/trial.ts";
import { effectTest } from "./effect-test.ts";
import { createInMemoryTestLayer, makeDurableStorage } from "./in-memory-layer.ts";
import { BASIS, KEY, observe } from "./space-pin-fixtures.ts";
import { rehearsalOutcome } from "./j9-fixtures.ts";
import { converted, lateBlocker, PLACEMENT_REPORT } from "./j11-fixtures.ts";

const alternative = { id: crypto.randomUUID(), revision: 0 };
const record = (
  document: DocumentKey,
  outcome: PlacementBuild.Res.Response = converted(document),
): BuildRecord => {
  const {
    documentKey: _document,
    report: _report,
    reason,
    blocker,
    generation,
    ...facts
  } = outcome;
  return {
    ...facts,
    reason: reason ?? null,
    blocker: blocker ?? null,
    generation: generation ?? null,
    document,
    receiptId: crypto.randomUUID(),
    actionReceiptId: crypto.randomUUID(),
    alternative,
    observationId: null,
    rehearsalRunId: null,
    rehearsalComparison: null,
  };
};
const boot = (durable = makeDurableStorage()) =>
  hostCoreLayer().pipe(Layer.provide(createInMemoryTestLayer({ durable }).layer));

effectTest(
  "J11 atomic document and alternative indexes survive reopening the authority, with one sequence per distinct receipt",
  () =>
    Effect.gen(function* () {
      const durable = makeDurableStorage();
      const other = documentKeySchema.parse(KEY + "|another");
      const first = record(KEY);
      const second = { ...record(KEY), alternative: { ...alternative, revision: 1 } };
      const [one, two, three] = yield* Effect.gen(function* () {
        const builds = yield* BuildReceipts;
        const one = yield* builds.record(first);
        expect(yield* builds.record(first)).toEqual(one);
        expect(
          (yield* Effect.flip(builds.record({ ...first, actionReceiptId: "changed" }))).problem,
        ).toBe("build.conflict");
        const two = yield* builds.record(second);
        const three = yield* builds.record({ ...record(other), alternative: null });
        expect([one.seq, two.seq, three.seq]).toEqual([1, 2, 3]);
        return [one, two, three];
      }).pipe(Effect.provide(boot(durable)));
      yield* Effect.gen(function* () {
        const builds = yield* BuildReceipts;
        expect(yield* builds.get(first.receiptId)).toEqual(Option.some(one));
        expect(yield* builds.list(KEY)).toEqual([two, one]);
        expect(yield* builds.list(other)).toEqual([three]);
        expect(yield* builds.ofAlternative(alternative)).toEqual([one]);
        expect(yield* builds.ofAlternative(second.alternative)).toEqual([two]);
        expect(yield* builds.record(first)).toEqual(one);
        expect((yield* builds.record(record(KEY))).seq).toBe(4);
      }).pipe(Effect.provide(boot(durable)));
    }),
);

effectTest("J11 fail closed on contradictory manual, automatic, Keep and rollback claims", () =>
  Effect.gen(function* () {
    const builds = yield* BuildReceipts;
    const manual = record(KEY);
    const failed = record(KEY, lateBlocker(KEY));
    const auto: BuildRecord = {
      ...record(KEY),
      mode: "automatic",
      state: "kept",
      kept: true,
      replaceable: false,
    };
    const rollback: BuildRecord = {
      ...failed,
      receiptId: crypto.randomUUID(),
      mode: "automatic",
      draftRetained: false,
    };
    const keep: BuildRecord = {
      ...record(KEY),
      action: "keep",
      state: "kept",
      kept: true,
      replaceable: false,
    };
    const invalid: BuildRecord[] = [
      { ...manual, observationId: "invalid" },
      { ...manual, kept: true },
      { ...manual, replaceable: false },
      { ...manual, mode: "automatic" },
      { ...manual, jointsVerified: false },
      { ...manual, clearanceVerified: false },
      { ...manual, placedUniqueIds: [] },
      { ...manual, targetRecheck: { ...manual.targetRecheck, passed: false } },
      { ...auto, kept: false },
      { ...auto, replaceable: true },
      { ...auto, jointsVerified: false },
      { ...auto, clearanceVerified: false },
      { ...keep, action: "convert" },
      { ...keep, replaceable: true },
      { ...keep, kept: false },
      { ...failed, draftRetained: false },
      { ...failed, residueCount: 1 },
      { ...failed, kept: true },
      { ...failed, placedElementIds: [1], placedUniqueIds: ["one"] },
      { ...rollback, residueCount: 1 },
    ];
    for (const bad of invalid)
      expect((yield* Effect.flip(builds.record(bad))).problem).toBe("build.invalid");
    expect(
      (yield* Effect.flip(
        builds.record({
          ...manual,
          placedUniqueIds: [trialIdentity(crypto.randomUUID(), 1), "two"],
        }),
      )).problem,
    ).toBe("rehearsal.not-reality");
    expect(yield* builds.list(KEY)).toEqual([]);
    for (const valid of [manual, failed, auto, rollback, keep])
      expect(yield* builds.record(valid)).toMatchObject(valid);
    expect((yield* builds.list(KEY)).map((r) => r.seq)).toEqual([5, 4, 3, 2, 1]);
  }).pipe(Effect.provide(boot())),
);

effectTest(
  "J11 compare only evidenced placement facts, preserving real Space observations and the separate rehearsal",
  () =>
    Effect.gen(function* () {
      const observed = yield* observe();
      const store = yield* RehearsalOutcomes;
      const decoded = decodeRehearsalOutcome(
        rehearsalOutcome(
          {
            run: crypto.randomUUID(),
            recipeSha256: "a".repeat(64),
            alternative,
            documentKey: KEY,
            openingFence: BASIS.fence,
            createdElementIds: [901, 902],
            createdUniqueIds: ["trial-duct", "trial-elbow"],
          },
          { placementReport: PLACEMENT_REPORT },
        ),
      );
      if (!decoded.success) throw decoded.error;
      const { answer, created } = spelledOutcome(decoded.data);
      const { region: _region, ...facts } = answer;
      const { run } = yield* store.record(
        {
          ...facts,
          alternative,
          document: KEY,
          inputs: [],
          claimed: answer.state,
          reason: null,
          method: "in-place",
        },
        created,
      );
      const actual = converted(KEY);
      const comparison = compareBuildToRehearsal(actual, run);
      expect(comparison).toMatchObject({
        matchesClearance: true,
        matchesJoints: true,
        differences: [],
      });
      expect(JSON.stringify(comparison)).not.toContain("trial:");
      expect(compareBuildToRehearsal(lateBlocker(KEY), run)).toMatchObject({
        matchesClearance: false,
        matchesJoints: false,
      });
      for (const placementReport of [null, "NOT COMMITTED. VERDICT: clear."])
        expect(compareBuildToRehearsal(actual, { ...run, placementReport })).toMatchObject({
          matchesClearance: false,
          matchesJoints: false,
        });
      expect(
        compareBuildToRehearsal(
          { ...actual, placedElementIds: [1], placedUniqueIds: ["only"] },
          run,
        ).summary,
      ).toContain("created 2 elements, build placed 1");
      expect(compareBuildToRehearsal({ ...actual, jointsVerified: false }, run)).toMatchObject({
        matchesClearance: true,
        matchesJoints: false,
      });
      const builds = yield* BuildReceipts;
      const saved = yield* builds.record({
        ...record(KEY),
        observationId: observed.observationId,
        rehearsalRunId: run.run,
        rehearsalComparison: comparison,
      });
      expect(saved.observationId).toBe(observed.observationId);
      expect((yield* Effect.flip(builds.record({ ...saved, observationId: null }))).problem).toBe(
        "build.conflict",
      );
      expect(yield* builds.get(saved.receiptId)).toEqual(Option.some(saved));
      expect(yield* builds.get(run.run)).toEqual(Option.none());
      expect(yield* store.get(saved.receiptId)).toEqual(Option.none());
      expect(yield* store.get(run.run)).toEqual(Option.some(run));
      expect(yield* (yield* SpaceObservations).getById(observed.observationId)).toEqual(
        Option.some(observed),
      );
      expect(yield* (yield* SpaceObservations).committedThrough).toBe(observed.commitSeq);
    }).pipe(Effect.provide(boot())),
);
