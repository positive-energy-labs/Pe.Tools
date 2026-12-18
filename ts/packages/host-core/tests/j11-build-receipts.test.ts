import { documentKeySchema, type DocumentKey } from "@pe/host-contracts/agent";
import type { PlacementBuild } from "@pe/host-contracts/generated";
import { Effect, Layer, Option } from "effect";
import { expect, test } from "vite-plus/test";
import {
  BuildReceipts,
  hostCoreLayer,
  judgeBuild,
  SpaceObservations,
  type BuildAttempt,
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
const attempt = (
  document: DocumentKey,
  native: PlacementBuild.Res.Response = converted(document),
): BuildAttempt => ({
  receiptId: crypto.randomUUID(),
  actionReceiptId: crypto.randomUUID(),
  document,
  observationId: null,
  alternative,
  rehearsalRunId: null,
  request: {
    action: native.action,
    mode: native.mode,
    level: "Level 1",
    expectedDocumentKey: document,
  },
  native,
});
const boot = (durable = makeDurableStorage()) =>
  hostCoreLayer().pipe(Layer.provide(createInMemoryTestLayer({ durable }).layer));

effectTest(
  "J11 atomic document and alternative indexes survive reopening the authority, with one sequence per distinct receipt",
  () =>
    Effect.gen(function* () {
      const durable = makeDurableStorage();
      const other = documentKeySchema.parse(KEY + "|another");
      const first = attempt(KEY);
      const second = { ...attempt(KEY), alternative: { ...alternative, revision: 1 } };
      const [one, two, three] = yield* Effect.gen(function* () {
        const builds = yield* BuildReceipts;
        const one = yield* builds.record(first);
        expect(yield* builds.record(first)).toEqual(one);
        expect(
          (yield* Effect.flip(builds.record({ ...first, actionReceiptId: "changed" }))).problem,
        ).toBe("build.conflict");
        const two = yield* builds.record(second);
        const three = yield* builds.record({ ...attempt(other), alternative: null });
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
        expect((yield* builds.record(attempt(KEY))).seq).toBe(4);
      }).pipe(Effect.provide(boot(durable)));
    }),
);

effectTest(
  "J11 contradictory manual, automatic, Keep and rollback claims are kept as incidents, never receipts",
  () =>
    Effect.gen(function* () {
      const builds = yield* BuildReceipts;
      const manual = converted(KEY);
      const failed = lateBlocker(KEY);
      const auto = {
        ...manual,
        mode: "automatic",
        state: "kept",
        kept: true,
        replaceable: false,
      } as const;
      const rollback = { ...failed, mode: "automatic", draftRetained: false } as const;
      const keep = {
        ...manual,
        action: "keep",
        state: "kept",
        kept: true,
        replaceable: false,
      } as const;
      const contradictions: ReadonlyArray<readonly [PlacementBuild.Res.Response, RegExp]> = [
        [{ ...manual, kept: true }, /replaceable until Keep/],
        [{ ...manual, replaceable: false }, /replaceable until Keep/],
        [{ ...manual, jointsVerified: false }, /verified joints/],
        [{ ...manual, clearanceVerified: false }, /clearance/],
        [{ ...manual, placedUniqueIds: [] }, /unpaired/],
        [{ ...manual, targetRecheck: { ...manual.targetRecheck, passed: false } }, /recheck/],
        [{ ...auto, kept: false }, /may keep/],
        [{ ...auto, replaceable: true }, /may keep/],
        [{ ...auto, jointsVerified: false }, /verified joints/],
        [{ ...keep, replaceable: true }, /may keep/],
        [{ ...keep, kept: false }, /may keep/],
        [{ ...failed, draftRetained: false }, /lost the editable draft/],
        [{ ...failed, residueCount: 1 }, /residue/],
        [{ ...failed, kept: true }, /clean rollback/],
        [{ ...failed, placedElementIds: [1], placedUniqueIds: ["one"] }, /clean rollback/],
        [{ ...rollback, residueCount: 1 }, /residue/],
      ];
      for (const [native, because] of contradictions) {
        const kept = yield* builds.record(attempt(KEY, native));
        if (kept.state !== "incident") throw Error(JSON.stringify(kept));
        expect(kept.native).toEqual(native);
        expect(kept.reasons.join(" ")).toMatch(because);
      }
      // The admitted request binds the reply: another action, generation or terminal set is an incident.
      const binding: ReadonlyArray<[Partial<BuildAttempt["request"]>, RegExp]> = [
        [{ action: "keep" }, /admitted manual keep/],
        [{ expectedGeneration: crypto.randomUUID() }, /generation/],
        [{ expectedTerminalIds: [88] }, /terminal/],
      ];
      for (const [request, because] of binding) {
        const bound = attempt(KEY, manual);
        const kept = yield* builds.record({ ...bound, request: { ...bound.request, ...request } });
        expect(kept.state === "incident" && kept.reasons.join(" ")).toMatch(because);
      }
      expect(
        (yield* Effect.flip(builds.record({ ...attempt(KEY), observationId: "invalid" }))).problem,
      ).toBe("build.invalid");
      expect(
        (yield* Effect.flip(
          builds.record(
            attempt(KEY, {
              ...manual,
              placedUniqueIds: [trialIdentity(crypto.randomUUID(), 1), "two"],
            }),
          ),
        )).problem,
      ).toBe("rehearsal.not-reality");
      const incidents = (yield* builds.list(KEY)).length;
      expect(incidents).toBe(contradictions.length + 3);
      for (const native of [manual, failed, auto, rollback, keep]) {
        const kept = yield* builds.record(attempt(KEY, native));
        expect(kept).toMatchObject({ state: native.state, residueCount: 0, action: native.action });
        expect(kept.state !== "incident" && kept.placed).toEqual(
          native.placedElementIds.map((elementId, i) => ({
            elementId,
            uniqueId: native.placedUniqueIds[i],
          })),
        );
      }
      expect((yield* builds.list(KEY)).map((r) => r.seq).slice(0, 5)).toEqual([
        incidents + 5,
        incidents + 4,
        incidents + 3,
        incidents + 2,
        incidents + 1,
      ]);
    }).pipe(Effect.provide(boot())),
);

effectTest(
  "J11 a receipt keeps its evidence provenance immutably, beside real Space observations and the separate rehearsal",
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
      const builds = yield* BuildReceipts;
      const recipe = {
        run: run.run,
        document: KEY,
        recipeSha256: run.recipeSha256,
        placement: { level: "Level 1", intentJson: null, convertDraft: true },
      };
      yield* builds.rememberRecipe(recipe);
      yield* builds.rememberRecipe(recipe);
      expect(
        (yield* Effect.flip(
          builds.rememberRecipe({
            ...recipe,
            placement: { ...recipe.placement, level: "Level 9" },
          }),
        )).problem,
      ).toBe("build.conflict");
      expect(yield* builds.recipe(run.run)).toEqual(Option.some(recipe));
      const cited = {
        ...attempt(KEY),
        observationId: observed.observationId,
        rehearsalRunId: run.run,
      };
      const saved = yield* builds.record(cited);
      expect(saved.observationId).toBe(observed.observationId);
      expect(JSON.stringify(saved)).not.toContain("trial:");
      expect((yield* Effect.flip(builds.record({ ...cited, observationId: null }))).problem).toBe(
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

test("preland-astra-01 #3: an uppercase or padded pin of the draft Revit checked earns its receipt on every path; a blank pin never does", () => {
  const manual = converted(KEY);
  const G1 = manual.checkedGeneration!;
  const G2 = "0b9e7d6c-5a4f-4e3d-9c2b-1a0f9e8d7c6b";
  const intentJson = JSON.stringify({ terminal: 55 });
  const kept = { ...manual, state: "kept", kept: true, replaceable: false } as const;
  // Revit reports canonical generations: replacing actions check G1 and make G2, the rest keep G1.
  const paths: ReadonlyArray<[Partial<BuildAttempt["request"]>, PlacementBuild.Res.Response]> = [
    [
      { action: "solve", intentJson },
      {
        ...manual,
        action: "solve",
        state: "drafted",
        generation: G2,
        draftRetained: true,
        replaceable: false,
        jointsVerified: false,
        placedElementIds: [],
        placedUniqueIds: [],
      },
    ],
    [
      { mode: "automatic", intentJson },
      { ...kept, mode: "automatic", generation: G2 },
    ],
    [{}, manual],
    [{ mode: "automatic" }, { ...kept, mode: "automatic" }],
    [{ action: "keep" }, { ...kept, action: "keep" }],
  ];
  const judged = (pin: string) =>
    paths.map(([request, native]) => {
      const bound = attempt(KEY, native);
      return judgeBuild({
        ...bound,
        request: { ...bound.request, ...request, expectedGeneration: pin },
      }).state;
    });
  expect(judged(G1)).toEqual(["drafted", "kept", "converted", "kept", "kept"]);
  for (const pin of [G1.toUpperCase(), `  ${G1} `, `\t${G1.toUpperCase()}\n`])
    expect(judged(pin), pin).toEqual(judged(G1));
  for (const pin of ["", "   "]) expect(new Set(judged(pin)), pin).toEqual(new Set(["incident"]));
});
