/**
 * One small observed world for pin tests: host document `project:ctr` at revision 3 holding `wall`
 * and `duct`, published through the real `SpaceObservations` owner (bytes before references).
 */
import { documentKeySchema, spaceElementKey } from "@pe/host-contracts/agent";
import { Effect, Layer } from "effect";
import { heavyReadCacheLayer } from "../src/cache/index.ts";
import { SpaceRunner, SpaceStagingInbox, type SpaceStagingReceipt } from "../src/contributions.ts";
import { checkpointHistoryLayer } from "../src/history/index.ts";
import { FactClock, sha256Hex } from "../src/index.ts";
import { workRoutesLayer } from "../src/journal/index.ts";
import { rehearsalOutcomesLayer } from "../src/rehearsal/index.ts";
import { designSelectionResolverLayer } from "../src/selection/index.ts";
import { OBSERVED } from "../src/selection/schema.ts";
import {
  manifestOfSnapshot,
  SpaceObservations,
  spaceObservationsLayer,
} from "../src/space/index.ts";
import { createInMemoryTestLayer, makeDurableStorage } from "./in-memory-layer.ts";

export const KEY = documentKeySchema.parse("project:ctr");
export const BASIS = {
  key: KEY,
  source: KEY,
  fence: { incarnationId: "i", openId: "o", keyEpoch: 0 },
  revision: 3,
};
/** The host source read at `basis`, as Newtonsoft writes C# `SourceObservation` (null members omitted). */
const placedAt = (basis: typeof BASIS) => ({
  placement: { hostDocumentKey: KEY, linkUniqueId: null },
  documentKey: KEY,
  availability: "loaded",
  revision: { kind: "observed", changeRevision: basis.revision, opening: basis.fence, basis },
  toHost: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  openWorksets: "",
});
export const PLACED = placedAt(BASIS);
const WALL = spaceElementKey({ hostDocumentKey: KEY, uniqueId: "wall" });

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
    Layer.provideMerge(
      Layer.mergeAll(
        rehearsalOutcomesLayer.pipe(Layer.provideMerge(spaceObservationsLayer)),
        heavyReadCacheLayer,
        services,
      ),
    ),
    Layer.provideMerge(
      Layer.mergeAll(createInMemoryTestLayer({ durable }).layer, FactClock.layer()),
    ),
  );

/** The rules a mesh capture runs with, as Newtonsoft writes C# `SpaceCaptureRules`. */
const MESH_RULES = {
  sources: ["Host"],
  categories: [],
  kinds: ["Solid", "Mesh"],
  layers: [],
  exclusions: [],
  acquisitionRequested: true,
};

type Gap = { placement: unknown; subjectUniqueId?: string | null; reason: string };
/**
 * What the producer's search omits for `coverage`: one unbounded deferral per placement that defers.
 * A placement's deferral gap always rides with one (Pe.Space `SnapshotDefect`).
 */
const deferralOmissions = (coverage: unknown[]) => {
  const placements = new Map<string, unknown>();
  for (const gap of coverage as Gap[])
    if (gap.reason === "deferred" && !gap.subjectUniqueId)
      placements.set(JSON.stringify(gap.placement), gap.placement);
  return [...placements.values()].map((placement) => ({ placement, reason: "deferred" }));
};

/** A producer-shaped C# `SpaceObservationSnapshot` of `wall` and `duct`, read at `basis` and `observedAt`. */
export const snapshotAt = (basis: typeof BASIS, observedAt: string, coverage: unknown[] = []) => ({
  schemaVersion: 1,
  observedAt,
  ruleVersion: "space-replay/1",
  frame: "host-internal-ft",
  basis: {
    hostDocumentKey: KEY,
    fence: basis.fence,
    revision: basis.revision,
    sources: [placedAt(basis)],
  },
  searches: [
    {
      boxes: [{ minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 }],
      detail: "mesh",
      rules: MESH_RULES,
      omissions: deferralOmissions(coverage),
    },
  ],
  sources: [
    {
      sourceIndex: 0,
      kind: "Host",
      placement: PLACED.placement,
      documentKey: KEY,
      elements: ["wall", "duct"].map((subjectUniqueId, i) => ({
        elementId: 100 + i,
        subjectUniqueId,
        outcome: "empty",
        reason: "none",
      })),
    },
  ],
  coverage,
  chunks: [],
});
const snapshot = (coverage: unknown[] = []) => snapshotAt(BASIS, "2026-12-17T08:00:00Z", coverage);

/** Publish one observation, with `scene` as its own retained picture when given. */
export const observe = (options: { coverage?: unknown[]; scene?: Uint8Array } = {}) =>
  Effect.gen(function* () {
    const scene = options.scene ?? null;
    const manifest = manifestOfSnapshot(
      snapshot(options.coverage),
      scene ? { sha256: sha256Hex(scene), byteLength: scene.byteLength } : null,
      OBSERVED,
    );
    const { record } = yield* (yield* SpaceObservations).publish({
      manifest,
      chunks: new Map(),
      scene,
    });
    return record;
  });

/** A pin request body over `observationId`, overridable per field. */
export const pinBody = (
  observationId: string,
  scene: string,
  over: Record<string, unknown> = {},
) => ({
  selection: { basis: BASIS, observationIds: [observationId] },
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

/** A schema-valid C# `SceneArtifact` for `bytes`, with a private staging receipt. */
const sceneArtifact = (
  bytes: Uint8Array,
  staging: Pick<SpaceStagingReceipt, "token" | "chunks" | "scene" | "linkMemoryOnly">,
) => {
  const id = sha256Hex(bytes);
  const url = `/pe/space/scenes/${id}/artifact`;
  const zero = (...keys: string[]) => Object.fromEntries(keys.map((k) => [k, 0]));
  const bounds = { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 };
  return {
    scene: {
      format: "space-scene-v6",
      frame: "host-internal-ft",
      hostDocumentKey: KEY,
      revision: 3,
      observedAt: "2026-12-17T08:00:00Z",
      bounds,
      ...zero(
        "triangles",
        "elements",
        "focusElements",
        "contextElements",
        "requestedElements",
        "omittedElements",
        "unavailableElements",
        "sources",
        "unreadSources",
        "detachedElements",
      ),
      phase: "focus",
      work: zero(
        "broadCandidates",
        "extractedElements",
        "extractedTriangles",
        "nativeMilliseconds",
        "peakRetainedTriangles",
        "nativeGeometryCalls",
        "acquiredTriangles",
        "contextGeometryCalls",
        "longestApiHoldMilliseconds",
        "cumulativeApiHoldMilliseconds",
        "sliceCount",
        "basisValidations",
        "ledgerTouches",
        "sessionHits",
        "rememberedHits",
      ),
      remembered: false,
      completeness: {
        complete: true,
        acquisitionLimitedElements: 0,
        approximateElements: 0,
        class: "exact",
      },
      levels: {
        ...zero("levels", "planes", "coincidentGroups", "unavailableSources"),
        work: zero("nativeMilliseconds", "startPrivateBytes", "endPrivateBytes"),
      },
    },
    evidence: {
      documentKey: KEY,
      revision: 3,
      observedAt: "2026-12-17T08:00:00Z",
      frame: "host-internal-ft",
      summary: {
        acquisitionRequested: false,
        detail: "mesh",
        sources: zero("loaded", "unloaded", "unavailable"),
        acquisition: zero(
          "acquired",
          "empty",
          "partial",
          "failed",
          "deferred",
          "approximate",
          "outsideScope",
        ),
        coverage: zero(
          "sourceUnread",
          "partialGeometry",
          "failedGeometry",
          "deferred",
          "approximate",
          "nested",
        ),
      },
      artifact: { id, url, bytes: bytes.byteLength },
      staging,
    },
    stagedChunkBytes: staging.chunks.reduce((total, chunk) => total + chunk.byteLength, 0),
    id,
    url,
    bytes: bytes.byteLength,
  };
};

/**
 * The engine's side of a projection, Layer-swapped: the runner stages `picture` privately and answers
 * the scene arm with its receipt and `omissions`, as `Pe.Space.Runner --serve` will; the inbox hands
 * the staged bytes over once. Every other question is the real runner's `unsupported-question` gap.
 */
export const projectingEngine = (picture: () => { bytes: Uint8Array; omissions: unknown[] }) => {
  const staged = new Map<string, Uint8Array>();
  return Layer.mergeAll(
    Layer.succeed(
      SpaceRunner,
      SpaceRunner.of({
        replay: ({ request }) =>
          Effect.sync(() => {
            const { snapshot: s, question } = request as {
              snapshot: { observationId: string };
              question: { kind: string };
            };
            const provenance = { observationId: s.observationId };
            if (question.kind !== "scene")
              return {
                schemaVersion: 1,
                status: "gap",
                provenance,
                gap: { kind: "unsupported-question", reason: "Not executed here." },
              };
            const { bytes, omissions } = picture();
            const token = sha256Hex(bytes).slice(0, 32);
            staged.set(token, bytes);
            const file = { sha256: sha256Hex(bytes), byteLength: bytes.byteLength };
            return {
              schemaVersion: 1,
              status: "answered",
              provenance,
              scene: {
                artifact: sceneArtifact(bytes, {
                  token,
                  chunks: [],
                  scene: file,
                  linkMemoryOnly: false,
                }),
                omissions,
              },
            };
          }),
      }),
    ),
    Layer.succeed(
      SpaceStagingInbox,
      SpaceStagingInbox.of({
        take: (receipt) =>
          Effect.sync(() => {
            const scene = staged.get(receipt.token) ?? null;
            staged.delete(receipt.token);
            return { snapshot: null, chunks: new Map(), scene };
          }),
      }),
    ),
  );
};
