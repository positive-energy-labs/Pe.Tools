/**
 * The J8 world (MAP J8), shared by the real-host proof (`j8-alternative-space.test.ts`) and the
 * browser journey's seed (`scripts/j8-seed.ts`): one host duct and one fan seen through two link
 * placements (east at identity, west shifted 30 ft), plus the J8 proposals — move the east fan into
 * the aisle at x = 14, replace the duct with a run at x = 24 and add a pipe that crosses it.
 */
import { encodeSolidBoxChunk, IDENTITY } from "./space-fixtures.ts";
import {
  DOC,
  FENCE,
  LINK,
  hostSource,
  linkPlacement,
  linkSource,
  snapshotOf,
} from "./space-snapshot-fixtures.ts";

export { DOC, FENCE, LINK };
export const basis = { key: DOC, source: DOC, fence: FENCE, revision: 9 };
export const shift = (dx: number) => [...IDENTITY.slice(0, 12), dx, 0, 0, 1];
/** The roster Revit reports while the J8 world is read: host revision 9, the link at 5 placed east
 * (identity) and west (30 ft), exactly as its capture records them. */
export const J8_ROSTER = {
  revision: 9,
  links: [linkPlacement("east", IDENTITY), linkPlacement("west", shift(30))],
};
export const fan = encodeSolidBoxChunk({
  docKey: LINK,
  elementId: 101,
  uniqueId: "fan",
  category: "Mechanical Equipment",
  box: { minX: 3, minY: 9, minZ: 4, maxX: 5, maxY: 11, maxZ: 6 },
});
export const duct = encodeSolidBoxChunk({
  docKey: DOC,
  elementId: 102,
  uniqueId: "duct",
  category: "Ducts",
  box: { minX: 7, minY: 7, minZ: 4, maxX: 9, maxY: 13, maxZ: 6 },
});
const placed = (chunk: typeof fan, elementId: number) => ({
  elementId,
  subjectUniqueId: chunk.ref.key.uniqueId,
  chunkSha256: chunk.ref.sha256,
  outcome: "acquired",
  reason: "none",
});
export const snapshot = snapshotOf({
  token: "j8",
  revision: 9,
  observedAt: "2026-12-17T09:00:00Z",
  reach: { minX: -30, minY: -30, minZ: -30, maxX: 70, maxY: 60, maxZ: 40 },
  sources: [hostSource(9), linkSource("east", IDENTITY), linkSource("west", shift(30))],
  placed: [
    { sourceIndex: 0, elements: [placed(duct, 102)] },
    { sourceIndex: 1, elements: [placed(fan, 101)] },
    { sourceIndex: 2, elements: [placed(fan, 101)] },
  ],
  chunks: [fan.ref, duct.ref],
});
export const placement = (linkUniqueId: string | null) => ({
  hostDocumentKey: DOC,
  linkUniqueId,
});
/** A 0.5 ft square vertical sweep through (x, 10) from z = 2 to z = 8: x = 14 is the aisle. */
export const cross = (x: number) => ({
  kind: "clearance",
  clearance: {
    polyline: [
      [x, 10, 2],
      [x, 10, 8],
    ],
    widthFt: 0.5,
    heightFt: 0.5,
    clearanceFt: 0,
  },
});

export const move = {
  id: "move-fan",
  kind: "move",
  subject: { placement: placement("east"), uniqueId: "fan" },
  delta: shift(10),
};
export const replace = {
  id: "reroute-duct",
  kind: "replace",
  subject: { placement: placement(null), uniqueId: "duct" },
  shape: {
    category: "Ducts",
    run: {
      start: [24, 7, 5],
      end: [24, 13, 5],
      profile: { kind: "rect", widthFt: 1.5, heightFt: 1, up: [0, 0, 1] },
    },
  },
};
export const pipe = {
  id: "new-pipe",
  kind: "add",
  shape: {
    category: "Pipes",
    run: { start: [20, 10, 5], end: [28, 10, 5], profile: { kind: "round", diameterFt: 0.5 } },
  },
};
export const edits = [move, replace, pipe];
