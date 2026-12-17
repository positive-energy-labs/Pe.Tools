/**
 * The one projection producer (the `space.query` scene arm) and the pins that bind to it, over the
 * real `:memory:` harness. The engine is Layer-swapped (`projectingEngine`) until Pe.Space projects.
 */
import { spacePinInputSchema, spaceSceneAnswerSchema } from "@pe/host-contracts/agent";
import { Effect, Option } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";
import { bytesCacheCodec } from "../src/cache/index.ts";
import { HeavyReadCache, sha256Hex } from "../src/index.ts";
import {
  querySpace,
  readSpacePin,
  readSpaceScene,
  saveSpacePin,
  spaceSceneCacheKey,
} from "../src/space/index.ts";
import { recipesOf } from "../src/space/recipes.ts";
import { effectTest } from "./effect-test.ts";
import { makeDurableStorage } from "./in-memory-layer.ts";
import {
  BASIS,
  boot,
  KEY,
  observe,
  PLACED,
  pinBody,
  projectingEngine,
  psc1,
} from "./space-pin-fixtures.ts";

const focus = [
  {
    documentKey: KEY,
    placement: { hostDocumentKey: KEY, linkUniqueId: null },
    subjectUniqueId: "wall",
  },
];
const ask = (observationId: string) =>
  querySpace(
    {
      observationId,
      basis: BASIS,
      question: {
        kind: "scene",
        scene: { focus, contextPaddingFt: 5, contextRepresentation: "meshes" },
      },
    },
    null,
  );
const approximate = { placement: PLACED.placement, reason: "approximate", count: 1 };

effectTest(
  "a projection publishes bytes then its receipt; a pin carries the projection's own gaps across eviction and restart",
  () =>
    Effect.gen(function* () {
      const durable = makeDurableStorage();
      let picture = psc1({});
      const engine = projectingEngine(() => ({ bytes: picture, omissions: [approximate] }));
      const scene = sha256Hex(picture);
      const pin = yield* Effect.gen(function* () {
        const record = yield* observe({
          coverage: [{ placement: PLACED.placement, reason: "deferred", count: 2 }],
        });
        const answered = yield* ask(record.observationId);
        expect(answered.status).toBe("answered");
        const answer = spaceSceneAnswerSchema.parse(answered.answer);
        expect(answer.artifact.id).toBe(scene);
        expect(answer.artifact.evidence.observationId).toBe(record.observationId);
        expect(answer.artifact.evidence.staging).toBeUndefined();
        expect(answer.omissions).toEqual([approximate]);
        expect(yield* recipesOf(scene)).toMatchObject([
          {
            digest: scene,
            contributingObservationIds: [record.observationId],
            omissions: [approximate],
            alternative: null,
          },
        ]);

        const input = spacePinInputSchema.parse(pinBody(record.observationId, scene));
        const saved = yield* saveSpacePin(input);
        expect(saved.omissions).toEqual([
          { placement: PLACED.placement, reason: "deferred", count: 2 },
          approximate,
        ]);

        // A picture the producer never published (cached bytes, no receipt).
        const stray = psc1({ tag: "stray" });
        yield* (yield* HeavyReadCache).put(
          spaceSceneCacheKey(sha256Hex(stray)),
          bytesCacheCodec,
          stray,
          {
            id: sha256Hex(stray),
            capturedAt: record.observedAt,
          },
        );
        const unreceipted = yield* Effect.flip(saveSpacePin({ ...input, scene: sha256Hex(stray) }));
        expect(unreceipted.message).toContain("No verified projection");

        // A projection that never draws the subject, and one drawn from another revision.
        picture = psc1({ focus: ["duct"] });
        yield* ask(record.observationId);
        const offSubject = yield* Effect.flip(
          saveSpacePin({ ...input, scene: sha256Hex(picture) }),
        );
        expect(offSubject.message).toContain("does not draw the subject");
        picture = psc1({ revision: 4 });
        expect((yield* Effect.flip(ask(record.observationId))).status).toBe(502);

        yield* TestClock.adjust(1);
        const cache = yield* HeavyReadCache;
        for (let i = 0; i < 32; i++) {
          const next = psc1({ tag: String(i) });
          yield* cache.put(spaceSceneCacheKey(sha256Hex(next)), bytesCacheCodec, next);
        }
        expect(yield* cache.get(spaceSceneCacheKey(scene), bytesCacheCodec)).toEqual(Option.none());
        expect(yield* readSpaceScene(scene)).toEqual({ kind: "verified", bytes: psc1({}) });
        return saved;
      }).pipe(Effect.provide(boot(engine, durable)));
      yield* Effect.gen(function* () {
        expect(yield* readSpacePin(pin.id)).toEqual({ pin, gaps: [] });
        durable.blobs.delete(scene);
        expect(yield* readSpacePin(pin.id)).toEqual({
          pin,
          gaps: [{ role: "scene", sha256: scene, reason: "missing" }],
        });
      }).pipe(Effect.provide(boot(engine, durable)));
    }),
);
