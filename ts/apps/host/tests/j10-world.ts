import type { DocumentKey } from "@pe/host-contracts/agent";
import { basis, duct, wall } from "./sync-spool-fixtures.ts";
import { IDENTITY, encodeSolidBoxChunk, type Aabb } from "./space-fixtures.ts";
import { REVIT_SAVE_FACTS, sha, stage } from "./space-snapshot-fixtures.ts";

export const FENCE = basis(0).fence;
type Row = typeof duct;
const REACH: Aabb = { minX: -5, minY: -5, minZ: -2, maxX: 40, maxY: 25, maxZ: 16 };

export const beam: Row = {
  elementId: 303,
  uniqueId: "beam-uid-303",
  versionGuid: "33333333-3333-3333-3333-333333333333",
  categoryId: -2001320,
  box: { minX: 14, minY: 0, minZ: 0, maxX: 15, maxY: 20, maxZ: 14 },
};
export const BEFORE = [wall(0), duct];
export const AFTER = [wall(0), duct, beam];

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
      basis: { ...basis(revision, doc), ...REVIT_SAVE_FACTS },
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
    searches: [
      {
        boxes: [REACH],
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

export const CROSSING = [
  [10, 5.5, 6],
  [10, 5.5, 11],
];
export const PIPE = {
  id: "pipe-a",
  kind: "add",
  shape: {
    category: "Pipes",
    run: { start: [12, 15, 4], end: [18, 15, 4], profile: { kind: "round", diameterFt: 0.5 } },
  },
};
