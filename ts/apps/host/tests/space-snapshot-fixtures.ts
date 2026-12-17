/**
 * The J4 Space fixtures: C#-shaped snapshot JSON, the private staging handoff as Revit writes it,
 * and direct `Pe.Space.Replay` through the real built runner, shared by the J4 drives.
 */
import { documentKeySchema } from "@pe/host-contracts/agent";
import { SpaceRunner } from "@pe/host-core";
import { Effect } from "effect";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { desktopSpaceRunnerLayer } from "../src/local/index.ts";
import { settle } from "./effect-test.ts";
import {
  IDENTITY,
  REFLECTED_LINK,
  ROTATED_LINK,
  RUNNER_BINARY,
  boxCorners,
  encodeSolidBoxChunk,
  type Aabb,
} from "./space-fixtures.ts";

export const DOC = documentKeySchema.parse("doc-space-offline");
export const LINK = "doc-space-offline-link";
export const FENCE = { incarnationId: "inc-sp", openId: "open-sp-1", keyEpoch: 1 };
export const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

export const hostSource = (revision: number) => ({
  placement: { hostDocumentKey: DOC },
  documentKey: DOC,
  revision: {
    kind: "observed",
    changeRevision: revision,
    version: "v1",
    opening: FENCE,
    basis: { key: DOC, source: DOC, fence: FENCE, revision },
  },
  toHost: IDENTITY,
  availability: "loaded",
  openWorksets: "",
});
export const linkSource = (linkUniqueId: string, toHost: number[], loaded = true) => ({
  placement: { hostDocumentKey: DOC, linkUniqueId },
  documentKey: LINK,
  revision: loaded
    ? {
        kind: "observed",
        changeRevision: 5,
        version: "lv1",
        opening: FENCE,
        basis: { key: LINK, source: LINK, fence: FENCE, revision: 5 },
      }
    : { kind: "unavailable", reason: "source-unread" },
  toHost,
  availability: loaded ? "loaded" : "unloaded",
  openWorksets: "",
});

/** One complete box C# `Scene.Write` searched (`SearchedRegion`), in the snapshot's own opening. */
export const searchedRegionOf = (
  reach: Aabb,
  revision: number,
  sources: ReturnType<typeof hostSource | typeof linkSource>[],
  representation = "native-mesh",
) => ({
  hostDocumentKey: DOC,
  fence: FENCE,
  revision,
  reach,
  rules: {
    sources: ["Host", "RevitLink"],
    categories: [],
    kinds: ["Solid", "Mesh"],
    layers: [],
    exclusions: [],
    scope: reach,
    reach: [boxCorners(reach)],
    representation,
    acquisitionRequested: true,
  },
  omissions: [],
  sources,
});

/**
 * Snapshot JSON as Newtonsoft writes C# `SpaceObservationSnapshot` (null members omitted): its
 * opening, then each box it searched (`searched`, default the one `reach`; `[]` for none).
 */
export function snapshotOf(opts: {
  token: string;
  revision: number;
  observedAt: string;
  reach: Aabb;
  searched?: Aabb[];
  representation?: string;
  unavailableFocus?: unknown[];
  sources: ReturnType<typeof hostSource | typeof linkSource>[];
  placed: Array<{ sourceIndex: number; elements: unknown[] }>;
  chunks: unknown[];
}) {
  return {
    schemaVersion: 1,
    observationId: opts.token,
    observedAt: opts.observedAt,
    ruleVersion: "space-replay/1",
    frame: "host-internal-ft",
    basis: { hostDocumentKey: DOC, fence: FENCE, revision: opts.revision, sources: opts.sources },
    searchedRegions: (opts.searched ?? [opts.reach]).map((box) =>
      searchedRegionOf(box, opts.revision, opts.sources, opts.representation),
    ),
    coverage: [],
    sources: opts.sources.map((s, i) => ({
      sourceIndex: i,
      kind: i === 0 ? "Host" : "RevitLink",
      placement: s.placement,
      documentKey: s.documentKey,
      elements: opts.placed.find((p) => p.sourceIndex === i)?.elements ?? [],
    })),
    chunks: opts.chunks,
    ...(opts.unavailableFocus ? { unavailableFocus: opts.unavailableFocus } : {}),
  };
}

export const beam = encodeSolidBoxChunk({
  docKey: LINK,
  elementId: 501,
  uniqueId: "beam-shared",
  category: "Structural Framing",
  box: { minX: 0, minY: 0, minZ: 5.5, maxX: 1, maxY: 20, maxZ: 12 },
});
const beamRef = {
  elementId: 501,
  subjectUniqueId: "beam-shared",
  chunkSha256: beam.ref.sha256,
  outcome: "acquired",
  reason: "none",
};
export const OCCUPIED: Aabb = { minX: 0, minY: -5, minZ: 0, maxX: 40, maxY: 25, maxZ: 14 };
export const EMPTY: Aabb = { minX: 100, minY: 0, minZ: 0, maxX: 140, maxY: 20, maxZ: 14 };
export const scenePsc1 = (() => {
  // The header binds the picture to its opening and draws the pinned beam as focus.
  const json = new TextEncoder().encode(
    JSON.stringify({
      evidence: { documentKey: DOC, revision: 9, sources: [hostSource(9)] },
      elements: [
        {
          focus: true,
          handle: { uniqueId: "beam-shared", linkInstanceUniqueId: "inst-reflected" },
        },
      ],
    }),
  );
  const b = new Uint8Array(8 + json.byteLength + 12);
  b.set([0x50, 0x53, 0x43, 0x31]);
  new DataView(b.buffer).setInt32(4, json.byteLength, true);
  b.set(json, 8);
  return b;
})();

/** What the C# `SpaceStaging` writer does: files under `<state>/cache/space-staging/<token>/`. */
export function stage(
  stateDir: string,
  files: { snapshot?: unknown; chunks?: Uint8Array[]; scene?: Uint8Array },
) {
  const token = randomUUID().replaceAll("-", "");
  const folder = join(stateDir, "cache", "space-staging", token);
  mkdirSync(join(folder, "chunks"), { recursive: true });
  const file = (path: string, bytes: Uint8Array) => {
    writeFileSync(join(folder, path), bytes);
    return { sha256: sha(bytes), byteLength: bytes.byteLength };
  };
  const snapshotBytes =
    files.snapshot === undefined
      ? null
      : new TextEncoder().encode(
          JSON.stringify({ ...(files.snapshot as object), observationId: token }),
        );
  return {
    token,
    folder,
    receipt: {
      token,
      ...(snapshotBytes ? { snapshot: file("snapshot.json", snapshotBytes) } : {}),
      chunks: (files.chunks ?? []).map((c) => file(join("chunks", `${sha(c)}.pesg`), c)),
      ...(files.scene ? { scene: file("scene.psc1", files.scene) } : {}),
    },
  };
}

export const ROUTE = {
  corridor: [0, 0, 0.5, 32, 20, 11.5],
  from: { point: [2, 10, 6], direction: [1, 0, 0], leadFt: 1 },
  to: { point: [30, 10, 6], direction: [-1, 0, 0], leadFt: 1 },
  widthFt: 1,
  heightFt: 1,
  clearanceFt: 0.167,
  cellFt: 0.25,
  maxOptions: 1,
};
export const EMPTY_ROUTE = {
  ...ROUTE,
  corridor: [100, 0, 0.5, 132, 20, 11.5],
  from: { ...ROUTE.from, point: [102, 10, 6] },
  to: { ...ROUTE.to, point: [130, 10, 6] },
};
export const withoutTimings = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(withoutTimings)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([k]) => !/(^ms$|Ms$)/.test(k))
            .map(([k, v]) => [k, withoutTimings(v)]),
        )
      : value;

export const occupiedSnapshot = (token = "producer") =>
  snapshotOf({
    token,
    revision: 9,
    observedAt: "2026-12-16T10:30:00Z",
    reach: OCCUPIED,
    sources: [
      hostSource(9),
      linkSource("inst-rotated", ROTATED_LINK),
      linkSource("inst-reflected", REFLECTED_LINK),
    ],
    placed: [
      { sourceIndex: 1, elements: [beamRef] },
      { sourceIndex: 2, elements: [beamRef] },
    ],
    chunks: [beam.ref],
  });

/** Direct `Pe.Space.Replay` on the same snapshot and bytes, through the same runner binary. */
export const direct = (snapshot: unknown, question: unknown) =>
  settle(
    Effect.gen(function* () {
      return yield* (yield* SpaceRunner).replay({
        request: { schemaVersion: 1, snapshot, question },
        chunks: [beam.chunk],
      });
    }).pipe(Effect.provide(desktopSpaceRunnerLayer({ command: { executable: RUNNER_BINARY } }))),
  ) as Promise<Record<string, any>>;
