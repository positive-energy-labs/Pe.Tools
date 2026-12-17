import { spaceElementKey, spacePinInputSchema } from "@pe/host-contracts/agent";
import { Effect, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";
import { bytesCacheCodec, heavyReadCacheLayer } from "../src/cache/index.ts";
import { checkpointHistoryLayer } from "../src/history/index.ts";
import { HeavyReadCache, sha256Hex } from "../src/index.ts";
import { workRoutesLayer } from "../src/journal/index.ts";
import { designSelectionResolverLayer } from "../src/selection/index.ts";
import {
  manifestOfSnapshot,
  readSpacePin,
  readSpaceScene,
  saveSpacePin,
  spaceProjectionId,
  spaceSceneCacheKey,
  SpaceObservations,
  spaceObservationsLayer,
} from "../src/space/index.ts";
import { effectTest } from "./effect-test.ts";
import { createInMemoryTestLayer, makeDurableStorage } from "./in-memory-layer.ts";

effectTest(
  "a crossing retains its exact projected scene across eviction and restart, and discloses lost evidence",
  () =>
    Effect.gen(function* () {
      const durable = makeDurableStorage();
      const boot = () =>
        designSelectionResolverLayer.pipe(
          Layer.provideMerge(checkpointHistoryLayer.pipe(Layer.provide(workRoutesLayer))),
          Layer.provideMerge(Layer.mergeAll(spaceObservationsLayer, heavyReadCacheLayer)),
          Layer.provideMerge(createInMemoryTestLayer({ durable }).layer),
        );
      const bytes = new TextEncoder().encode("PSC1 projected");
      const scene = sha256Hex(bytes);
      const pin = yield* Effect.gen(function* () {
        const key = "project:pin";
        const basis = {
          key,
          source: key,
          fence: { incarnationId: "i", openId: "o", keyEpoch: 0 },
          revision: 3,
        };
        const source = (linkUniqueId: string | null, availability: string) => ({
          placement: { hostDocumentKey: key, linkUniqueId },
          availability,
          revision: { basis },
          toHost: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        });
        const placed = source(null, "loaded");
        const manifest = manifestOfSnapshot(
          {
            schemaVersion: 1,
            observedAt: "2026-12-17T08:00:00Z",
            ruleVersion: "space-replay/1",
            region: {
              hostDocumentKey: key,
              fence: basis.fence,
              revision: 3,
              reach: {},
              rules: {},
              omissions: [],
              sources: [placed, source("absent", "unloaded")],
            },
            sources: [{ placement: placed.placement, elements: [{ subjectUniqueId: "wall" }] }],
            coverage: [{ placement: placed.placement, reason: "deferred", count: 2 }],
            chunks: [],
          },
          null,
        );
        const { record } = yield* (yield* SpaceObservations).publish(
          { manifest, chunks: [], scene: null },
          { standing: "dated" },
        );
        const { observationId } = record;
        const input = spacePinInputSchema.parse({
          selection: { basis, observationId, point: null, intent: "live" },
          scene,
          subject: spaceElementKey({ hostDocumentKey: key, uniqueId: "wall" }),
          path: [
            [1, 2, 3],
            [4, 2, 3],
          ],
          stationFt: 1.75,
          section: { kind: "plane", axis: "x", offset: 2.75, keep: "below" },
          camera: { kind: "orbit", pivot: [2.75, 2, 3], yaw: 1, elev: 0.25, zoom: 1 },
          measurement: { verdict: "sampled-gap", method: "probe", valueFt: 0.2 },
          omissions: [],
        });
        const cache = yield* HeavyReadCache;
        const sceneKey = spaceSceneCacheKey(scene);
        yield* cache.put(sceneKey, bytesCacheCodec, bytes);
        expect(yield* Effect.flip(saveSpacePin(input))).toMatchObject({ status: 409 });
        yield* cache.put(sceneKey, bytesCacheCodec, bytes, {
          id: spaceProjectionId(observationId, scene),
          capturedAt: record.observedAt,
        });
        const full = yield* Effect.flip(
          saveSpacePin({ ...input, measurement: { ...input.measurement, verdict: "full-clear" } }),
        );
        expect(full.message).toContain("Omissions cannot certify clearance");
        const saved = yield* saveSpacePin(input);
        expect(saved.omissions).toEqual([
          {
            placement: { hostDocumentKey: key, linkUniqueId: "absent" },
            reason: "source-unread",
            count: 1,
          },
          { placement: placed.placement, reason: "deferred", count: 2 },
        ]);
        yield* TestClock.adjust(1);
        for (let i = 0; i < 32; i++) {
          const next = new TextEncoder().encode("PSC1 " + i);
          yield* cache.put(spaceSceneCacheKey(sha256Hex(next)), bytesCacheCodec, next);
        }
        expect(yield* cache.get(sceneKey, bytesCacheCodec)).toEqual(Option.none());
        expect(yield* readSpaceScene(scene)).toEqual({ kind: "verified", bytes });
        return saved;
      }).pipe(Effect.provide(boot()));
      yield* Effect.gen(function* () {
        expect(yield* readSpacePin(pin.id)).toEqual({ pin, gaps: [] });
        expect(yield* readSpaceScene(scene)).toEqual({ kind: "verified", bytes });
        durable.blobs.delete(scene);
        expect(yield* readSpacePin(pin.id)).toEqual({
          pin,
          gaps: [{ role: "scene", sha256: scene, reason: "missing" }],
        });
      }).pipe(Effect.provide(boot()));
    }),
);
