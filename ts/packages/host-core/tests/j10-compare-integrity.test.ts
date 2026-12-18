/**
 * J10 · Decision Compare integrity (review F5–F8), on the real composed host over `:memory:` pe.db
 * (`j10-host.ts`) with a Layer-swapped engine that answers from the observation it was handed:
 *
 * - F5: a capture of an older revision delivered late never moves the live side backwards; its
 *   basis label and its replay are the same evidence.
 * - F6: a live side naming another document refuses before anything is read.
 * - F7: a pin committed after a point's seal, in the same clock millisecond, is not the point's.
 * - F8: a slice that differs only by one element is a change; elapsed time alone is not.
 */
import { spacePinInputSchema } from "@pe/host-contracts/agent";
import type { OpRequestOf } from "@pe/host-contracts/operation-types";
import { Effect, Layer } from "effect";
import { expect } from "vite-plus/test";
import { CheckpointHistory, sha256Hex } from "../src/index.ts";
import { SpaceRunner, SpaceStagingInbox } from "../src/contributions.ts";
import { compareDecisions } from "../src/selection/index.ts";
import { OBSERVED } from "../src/selection/schema.ts";
import { manifestOfSnapshot, saveSpacePin, SpaceObservations } from "../src/space/index.ts";
import { effectTest } from "./effect-test.ts";
import { boot, on } from "./j10-host.ts";
import { BASIS, KEY, PLACED, observe, pinBody, psc1 } from "./space-pin-fixtures.ts";

type Request = OpRequestOf<"decision.compare">;
const DOC = KEY;
const BEAM = "beam-uid-303";
/** Observations whose world holds the beam; the engine reads only the snapshot it is handed. */
const withBeam = new Set<string>();

const engine = Layer.mergeAll(
  Layer.succeed(
    SpaceRunner,
    SpaceRunner.of({
      replay: ({ request }) =>
        Effect.sync(() => {
          const { snapshot, question } = request as {
            snapshot: { observationId: string };
            question: { kind: string };
          };
          const beam = withBeam.has(snapshot.observationId);
          const elements = beam ? ["wall", "duct", BEAM] : ["wall", "duct"];
          return {
            schemaVersion: 1,
            status: "answered",
            provenance: { observationId: snapshot.observationId, proposalsSha256: null },
            // Elapsed time differs on every replay; it is never a difference between two sides.
            [question.kind]:
              question.kind === "slice"
                ? {
                    elements: elements.map((uniqueId) => ({ handle: { uniqueId } })),
                    ms: Math.random(),
                  }
                : {
                    verdict: "full-blocked",
                    minClearanceFt: 0,
                    obstructions: [{ handle: { uniqueId: "duct" }, distanceFt: 0 }],
                    ms: Math.random(),
                  },
          };
        }),
    }),
  ),
  SpaceStagingInbox.unavailable,
);

/** One observed capture of this opening at `revision`, read by Revit at `observedAt`. */
const observeAt = (revision: number, observedAt: string) =>
  Effect.gen(function* () {
    const basis = { ...BASIS, revision };
    const manifest = manifestOfSnapshot(
      {
        schemaVersion: 1,
        observedAt,
        ruleVersion: "space-replay/1",
        basis: {
          hostDocumentKey: KEY,
          fence: BASIS.fence,
          revision,
          sources: [{ ...PLACED, revision: { basis } }],
        },
        searchedBoxes: [
          {
            box: { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 },
            detail: "mesh",
            rules: {},
            omissions: [],
          },
        ],
        sources: [
          {
            placement: PLACED.placement,
            elements: [{ subjectUniqueId: "wall" }, { subjectUniqueId: "duct" }],
          },
        ],
        coverage: [],
        chunks: [],
      },
      null,
      OBSERVED,
    );
    const { record } = yield* (yield* SpaceObservations).publish({
      manifest,
      chunks: [],
      scene: null,
    });
    return record;
  });
const SLICE = { kind: "slice", slice: { plane: { axis: "z", offset: 5 } } } as const;
const pinOver = (observationId: string, scene: Uint8Array) =>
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

/**
 * Revision 3 (the open roster's) is sealed in a point; the model then moves to revision 4 and
 * Revit reads it (the beam).
 */
const sealedThenRead = Effect.gen(function* () {
  const host = yield* boot(engine);
  const run = on(host);
  yield* Effect.addFinalizer(() => host.stop);
  const before = yield* run(observe());
  const point = yield* run(CheckpointHistory.use((h) => h.record(DOC, { kind: "captured" })));
  expect(point.basisId).toBe(before.basisId);
  yield* host.revise(4);
  const after = yield* run(observeAt(4, "2026-12-17T09:00:00Z"));
  withBeam.add(after.observationId);
  const compare = (left: Request["left"], right: Request["right"]) =>
    run(compareDecisions({ document: DOC, left, right, question: SLICE }));
  return { run, point, after, compare };
});
const LIVE = { kind: "live" } as const;

effectTest("J10 F5: a late capture of an older revision never moves live backwards", () =>
  Effect.gen(function* () {
    const { run, point, after, compare } = yield* sealedThenRead;
    const ahead = yield* compare({ kind: "point", pointId: point.id }, LIVE);
    expect(ahead.right.side.basisId).toBe(after.basisId);
    // Revision 2, read an hour before revision 4, committed last: commit order is not news.
    const late = yield* run(observeAt(2, "2026-12-17T07:00:00Z"));
    expect(late.commitSeq).toBeGreaterThan(after.commitSeq);
    const again = yield* compare({ kind: "point", pointId: point.id }, LIVE);
    // The side's model state and its replay are the same evidence: revision 4's capture.
    expect(again.right.side.basisId).toBe(after.basisId);
    expect(again.right.spatialAnswer?.provenance?.observationIds).toEqual([after.observationId]);
  }),
);

effectTest("J10 F8: a slice that differs by one element is a change; elapsed time is not", () =>
  Effect.gen(function* () {
    const { point, compare } = yield* sealedThenRead;
    const view = yield* compare({ kind: "point", pointId: point.id }, LIVE);
    const spatial = view.diff.measurementChanges.find((m) => m.kind === "spatial");
    // Only live's section holds the beam. That is a change, whatever the answer's kind.
    expect(spatial?.changed).toBe(true);
    expect(JSON.stringify(spatial?.right)).toContain(BEAM);
    expect(JSON.stringify(spatial?.left)).not.toContain(BEAM);
    // The same side twice differs only in elapsed time: no change.
    const same = yield* compare(LIVE, LIVE);
    expect(same.diff.measurementChanges.find((m) => m.kind === "spatial")?.changed).toBe(false);
  }),
);

effectTest("J10 F6: a live side of another document refuses before anything is read", () =>
  Effect.gen(function* () {
    const host = yield* boot(engine);
    const run = on(host);
    yield* Effect.addFinalizer(() => host.stop);
    yield* run(observe());
    const refusal = yield* Effect.flip(
      run(
        compareDecisions({
          document: DOC,
          left: { kind: "live" },
          right: { kind: "live", document: "project:other" },
        }),
      ),
    );
    expect(refusal).toMatchObject({ problem: "selection.document-mismatch", status: 409 });
  }),
);

effectTest(
  "J10 F7: a pin committed after the seal in the same millisecond is not the point's",
  () =>
    Effect.gen(function* () {
      const host = yield* boot(engine);
      const run = on(host);
      yield* Effect.addFinalizer(() => host.stop);
      const scene = psc1({});
      const observation = yield* run(observe({ scene }));
      const kept = yield* run(pinOver(observation.observationId, scene));
      const point = yield* run(CheckpointHistory.use((h) => h.record(DOC, { kind: "captured" })));
      // No clock moves: the later pin has the point's own millisecond, over the point's own evidence.
      const later = yield* run(pinOver(observation.observationId, scene));
      expect([kept.pinnedAtMs, later.pinnedAtMs]).toEqual([point.atMs, point.atMs]);
      const view = yield* run(
        compareDecisions({
          document: DOC,
          left: { kind: "point", pointId: point.id },
          right: { kind: "live" },
        }),
      );
      expect(view.left.pins.map((p) => p.pin.id)).toEqual([kept.id]);
      expect(view.right.pins.map((p) => p.pin.id)).toEqual([kept.id, later.id]);
    }),
);
