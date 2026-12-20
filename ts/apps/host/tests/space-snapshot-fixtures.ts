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
import { settle } from "./settle.ts";
import {
  IDENTITY,
  REFLECTED_LINK,
  ROTATED_LINK,
  RUNNER_BINARY,
  encodeSolidBoxChunk,
  type Aabb,
} from "./space-fixtures.ts";

export const DOC = documentKeySchema.parse("doc-space-offline");
export const LINK = "doc-space-offline-link";
export const FENCE = { incarnationId: "inc-sp", openId: "open-sp-1", keyEpoch: 1 };
/** The link's own opening: a loaded link is its own roster row, never the host's opening. */
const LINK_FENCE = {
  incarnationId: FENCE.incarnationId,
  openId: "open-sp-link",
  keyEpoch: 1,
};
/** One placement of the link document at revision 5, as Revit's source read reports it. */
export const linkPlacement = (placement: string, toHost: number[], revision = 5) => ({
  key: LINK,
  fence: LINK_FENCE,
  revision,
  placement,
  toHost,
});
/** The roster Revit reports while `linkedSources` is read: host revision 9, the link at 5 placed
 * twice (rotated and reflected), exactly as a capture records them. */
export const LINKED = {
  revision: 9,
  links: [
    linkPlacement("inst-rotated", ROTATED_LINK),
    linkPlacement("inst-reflected", REFLECTED_LINK),
  ],
};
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
        opening: LINK_FENCE,
        basis: { key: LINK, source: LINK, fence: LINK_FENCE, revision: 5 },
      }
    : { kind: "unavailable", reason: "source-unread" },
  toHost,
  availability: loaded ? "loaded" : "unloaded",
  openWorksets: "",
});

/** Snapshot JSON as Newtonsoft writes C# `SpaceObservationSnapshot` (null members omitted). */
export function snapshotOf(opts: {
  token: string;
  revision: number;
  observedAt: string;
  reach: Aabb;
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
    basis: {
      hostDocumentKey: DOC,
      fence: FENCE,
      revision: opts.revision,
      sources: opts.sources,
    },
    searches: [
      {
        boxes: [opts.reach],
        detail: "mesh",
        rules: {
          sources: ["Host", "RevitLink"],
          categories: [],
          kinds: ["Solid", "Mesh"],
          layers: [],
          exclusions: [],
          acquisitionRequested: true,
        },
        omissions: [],
      },
    ],
    coverage: [],
    sources: opts.sources.map((s, i) => ({
      sourceIndex: i,
      kind: i === 0 ? "Host" : "RevitLink",
      placement: s.placement,
      documentKey: s.documentKey,
      elements: opts.placed.find((p) => p.sourceIndex === i)?.elements ?? [],
    })),
    chunks: opts.chunks,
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
      evidence: { documentKey: DOC, revision: 9 },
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
  files: {
    snapshot?: unknown;
    chunks?: Uint8Array[];
    scene?: Uint8Array;
    linkMemoryOnly?: boolean;
  },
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
      linkMemoryOnly: files.linkMemoryOnly ?? false,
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

/** Every source a capture reads while the roster is `LINKED`: the host and both link placements. */
export const linkedSources = () => [
  hostSource(9),
  linkSource("inst-rotated", ROTATED_LINK),
  linkSource("inst-reflected", REFLECTED_LINK),
];

export const occupiedSnapshot = (token = "producer") =>
  snapshotOf({
    token,
    revision: 9,
    observedAt: "2026-12-16T10:30:00Z",
    reach: OCCUPIED,
    sources: linkedSources(),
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

/** Created inside a rehearsal: Revit's UniqueId ends in its ElementId (900001 = 0xdbba1). */
export const TRIAL_DUCT = "6f1d2c3b-aaaa-4bbb-8ccc-0123456789ab-000dbba1";
export const TRIAL_ELEMENT = 900001;

/** A trial region as Revit read it inside the rolled-back group, as `stage` files: one new duct across the route. */
export const trialRegion = ({
  elementId = TRIAL_ELEMENT,
  uniqueId = TRIAL_DUCT,
  token = "trial",
} = {}) => {
  const duct = encodeSolidBoxChunk({
    docKey: DOC,
    elementId,
    uniqueId,
    category: "Ducts",
    box: { minX: 14, minY: 9, minZ: 5, maxX: 16, maxY: 11, maxZ: 7 },
  });
  const element = { elementId, subjectUniqueId: uniqueId, chunkSha256: duct.ref.sha256 };
  return {
    snapshot: snapshotOf({
      token,
      revision: 12,
      observedAt: "2026-12-17T09:00:00Z",
      reach: OCCUPIED,
      sources: [hostSource(12)],
      placed: [{ sourceIndex: 0, elements: [{ ...element, outcome: "acquired", reason: "none" }] }],
      chunks: [duct.ref],
    }),
    chunks: [duct.chunk.bytes],
  };
};
