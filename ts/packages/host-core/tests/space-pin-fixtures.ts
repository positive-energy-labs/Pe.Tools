/**
 * One small observed world for pin tests: host document `project:ctr` at revision 3 holding `wall`
 * and `duct`, published through the real `SpaceObservations` owner (bytes before references).
 */
import { spaceElementKey } from "@pe/host-contracts/agent";
import { Effect, Layer } from "effect";
import { heavyReadCacheLayer } from "../src/cache/index.ts";
import { SpaceRunner, SpaceStagingInbox } from "../src/contributions.ts";
import { checkpointHistoryLayer } from "../src/history/index.ts";
import { sha256Hex } from "../src/index.ts";
import { workRoutesLayer } from "../src/journal/index.ts";
import { designSelectionResolverLayer } from "../src/selection/index.ts";
import {
  manifestOfSnapshot,
  SpaceObservations,
  spaceObservationsLayer,
} from "../src/space/index.ts";
import { createInMemoryTestLayer, makeDurableStorage } from "./in-memory-layer.ts";

export const KEY = "project:ctr";
export const BASIS = {
  key: KEY,
  source: KEY,
  fence: { incarnationId: "i", openId: "o", keyEpoch: 0 },
  revision: 3,
};
export const PLACED = {
  placement: { hostDocumentKey: KEY, linkUniqueId: null },
  availability: "loaded",
  revision: { basis: BASIS },
  toHost: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
};
export const WALL = spaceElementKey({ hostDocumentKey: KEY, uniqueId: "wall" });

/** PSC1 with a real header: "PSC1", u32 metadata length, metadata JSON, zero triangles. */
export const psc1 = (metadata: {
  documentKey?: string;
  revision?: number;
  focus?: ReadonlyArray<string>;
  tag?: string;
}) => {
  const json = new TextEncoder().encode(
    JSON.stringify({
      tag: metadata.tag ?? "",
      evidence: { documentKey: metadata.documentKey ?? KEY, revision: metadata.revision ?? 3 },
      elements: (metadata.focus ?? ["wall"]).map((uniqueId) => ({
        focus: true,
        handle: { uniqueId },
      })),
    }),
  );
  const bytes = new Uint8Array(8 + json.byteLength);
  bytes.set([0x50, 0x53, 0x43, 0x31]);
  new DataView(bytes.buffer).setUint32(4, json.byteLength, true);
  bytes.set(json, 8);
  return bytes;
};

export const boot = (
  services: Layer.Layer<SpaceRunner | SpaceStagingInbox> = Layer.mergeAll(
    SpaceRunner.unavailable,
    SpaceStagingInbox.unavailable,
  ),
  durable = makeDurableStorage(),
) =>
  designSelectionResolverLayer.pipe(
    Layer.provideMerge(checkpointHistoryLayer.pipe(Layer.provide(workRoutesLayer))),
    Layer.provideMerge(Layer.mergeAll(spaceObservationsLayer, heavyReadCacheLayer, services)),
    Layer.provideMerge(createInMemoryTestLayer({ durable }).layer),
  );

export const snapshot = (coverage: unknown[] = []) => ({
  schemaVersion: 1,
  observedAt: "2026-12-17T08:00:00Z",
  ruleVersion: "space-replay/1",
  region: {
    hostDocumentKey: KEY,
    fence: BASIS.fence,
    revision: 3,
    reach: {},
    rules: {},
    omissions: [],
    sources: [PLACED],
  },
  sources: [
    {
      placement: PLACED.placement,
      elements: [{ subjectUniqueId: "wall" }, { subjectUniqueId: "duct" }],
    },
  ],
  coverage,
  chunks: [],
});

/** Publish one observation, with `scene` as its own retained picture when given. */
export const observe = (options: { coverage?: unknown[]; scene?: Uint8Array } = {}) =>
  Effect.gen(function* () {
    const scene = options.scene ?? null;
    const manifest = manifestOfSnapshot(
      snapshot(options.coverage),
      scene ? { sha256: sha256Hex(scene), byteLength: scene.byteLength } : null,
    );
    const { record } = yield* (yield* SpaceObservations).publish(
      { manifest, chunks: [], scene },
      { standing: "dated" },
    );
    return record;
  });

/** A pin request body over `observationId`, overridable per field. */
export const pinBody = (
  observationId: string,
  scene: string,
  over: Record<string, unknown> = {},
) => ({
  selection: { basis: BASIS, observationId },
  scene,
  subject: WALL,
  path: [
    [0, 0, 0],
    [10, 0, 0],
  ],
  stationFt: 5,
  section: { kind: "plane", axis: "x", offset: 5, keep: "below" },
  camera: { kind: "orbit", pivot: [5, 0, 0], yaw: 0, elev: 0, zoom: 1 },
  measurement: { verdict: "sampled-gap", method: "probe", valueFt: 0.2 },
  omissions: [],
  ...over,
});
