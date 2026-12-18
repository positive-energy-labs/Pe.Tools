/**
 * The J10 world: two private locals of one central (`doc:central-local-1`, `doc:central-local-2`),
 * each a host document holding a wall and a duct; a beam that one local synchronizes and the other
 * receives. Space captures are C#-shaped host-only snapshots over PESG solid boxes whose UniqueIds are
 * the sync digest's, so a sync and a capture join by `uniqueId` and nothing else.
 */
import type { DocumentKey } from "@pe/host-contracts/agent";
import { basis, duct, wall } from "./sync-spool-fixtures.ts";
import { IDENTITY, encodeSolidBoxChunk, type Aabb } from "./space-fixtures.ts";
import { sha, stage } from "./space-snapshot-fixtures.ts";

export const FENCE = basis(0).fence;
type Row = typeof duct;
const REACH: Aabb = { minX: -5, minY: -5, minZ: -2, maxX: 40, maxY: 25, maxZ: 16 };

/** The beam a sync brings into Alternative A's pipe route (x 14..15 across every y). */
export const beam: Row = {
  elementId: 303,
  uniqueId: "beam-uid-303",
  versionGuid: "33333333-3333-3333-3333-333333333333",
  categoryId: -2001320,
  box: { minX: 14, minY: 0, minZ: 0, maxX: 15, maxY: 20, maxZ: 14 },
};
export const BEFORE = [wall(0), duct];
export const AFTER = [wall(0), duct, beam];

/** A digest row Space can draw: one with a box (a digest may carry a row without one). */
const boxOf = (row: Row): Aabb => {
  if (!row.box) throw new Error(`${row.uniqueId} has no box to capture`);
  return row.box;
};
const chunkOf = (doc: DocumentKey, row: Row) =>
  encodeSolidBoxChunk({
    docKey: doc,
    elementId: row.elementId,
    uniqueId: row.uniqueId,
    category: "Generic Models",
    box: boxOf(row),
  });

/** One Space capture of `doc` at `revision` holding exactly `rows`, as C# `SpaceStaging` stages it. */
export const capture = (
  stateDir: string,
  doc: DocumentKey,
  revision: number,
  rows: ReadonlyArray<Row>,
  scene?: Uint8Array,
) => {
  const chunks = rows.map((row) => chunkOf(doc, row));
  const source = {
    placement: { hostDocumentKey: doc },
    documentKey: doc,
    revision: {
      kind: "observed",
      changeRevision: revision,
      version: "v1",
      opening: FENCE,
      basis: basis(revision, doc),
    },
    toHost: IDENTITY,
    availability: "loaded",
    openWorksets: "",
  };
  const snapshot = {
    schemaVersion: 1,
    observationId: "producer",
    observedAt: `2026-12-17T10:${String(revision).padStart(2, "0")}:00Z`,
    ruleVersion: "space-replay/1",
    frame: "host-internal-ft",
    basis: { hostDocumentKey: doc, fence: FENCE, revision, sources: [source] },
    searchedBoxes: [
      {
        box: REACH,
        detail: "mesh",
        rules: {
          sources: ["Host"],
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
    sources: [
      {
        sourceIndex: 0,
        kind: "Host",
        placement: source.placement,
        documentKey: doc,
        elements: rows.map((row, i) => ({
          elementId: row.elementId,
          subjectUniqueId: row.uniqueId,
          chunkSha256: chunks[i]!.ref.sha256,
          outcome: "acquired",
          reason: "none",
        })),
      },
    ],
    chunks: chunks.map((c) => c.ref),
  };
  const staged = stage(stateDir, {
    snapshot,
    chunks: chunks.map((c) => c.chunk.bytes),
    ...(scene ? { scene } : {}),
  });
  return {
    evidence: {
      documentKey: doc,
      ...(scene
        ? {
            artifact: {
              id: sha(scene),
              url: `/pe/space/scenes/${sha(scene)}/artifact`,
              bytes: scene.byteLength,
            },
          }
        : {}),
      staging: staged.receipt,
    },
    ...(scene ? { scene: { elements: 1 } } : {}),
  };
};

/** A retained PSC1 picture of the duct at `revision`: header only, the duct as its focus. */
export const ductPicture = (doc: DocumentKey, revision: number) => {
  const json = new TextEncoder().encode(
    JSON.stringify({
      evidence: { documentKey: doc, revision },
      elements: [{ focus: true, handle: { uniqueId: duct.uniqueId } }],
    }),
  );
  const bytes = new Uint8Array(8 + json.byteLength + 12);
  bytes.set([0x50, 0x53, 0x43, 0x31]);
  new DataView(bytes.buffer).setInt32(4, json.byteLength, true);
  bytes.set(json, 8);
  return bytes;
};

/** B's crossing: a vertical 0.5 ft sweep at (10, 5.5) through the duct (z 8..9). */
export const CROSSING = [
  [10, 5.5, 6],
  [10, 5.5, 11],
];
/** A's proposed pipe at y = 15, z = 4, crossing x = 14..15 where the beam will arrive. */
export const PIPE = {
  id: "pipe-a",
  kind: "add",
  shape: {
    category: "Pipes",
    run: { start: [12, 15, 4], end: [18, 15, 4], profile: { kind: "round", diameterFt: 0.5 } },
  },
};
export const sweep = (polyline: number[][]) => ({
  kind: "clearance",
  clearance: { polyline, widthFt: 0.5, heightFt: 0.5, clearanceFt: 0 },
});
