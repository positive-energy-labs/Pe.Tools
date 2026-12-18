/**
 * Staging (`manifestOfSnapshot`) and publication (`spaceObservationManifestSchema`) admit exactly the
 * snapshots Pe.Space's `SnapshotDefect` admits. Every supplied extent (searched box, omission,
 * deferral gap, placed element, focus reading) needs six finite, ordered coordinates; an absent one
 * stays unknown. Every coverage gap counts at least one element. Rules, entries, enums and the top-level coverage, sources and frame must be present.
 * A focus-only capture records `searches: []`; a search never records `boxes: []`.
 */
import { describe, expect, it } from "vite-plus/test";
import { OBSERVED } from "../src/selection/schema.ts";
import { manifestOfSnapshot, spaceObservationManifestSchema } from "../src/space/index.ts";
import { BASIS, KEY, PLACED, snapshotAt } from "./space-pin-fixtures.ts";

type Snapshot = Record<string, any>;
const DUCT = { minX: 4, minY: 4, minZ: 4, maxX: 6, maxY: 6, maxZ: 6 };

/** A deferred duct inside a searched box: an omission, the placement's counted deferral gap and a placed element, each bounded. */
const deferredDuct = (): Snapshot => {
  const snapshot: Snapshot = structuredClone(snapshotAt(BASIS, "2026-12-17T08:00:00Z"));
  snapshot.searches[0].boxes = [{ minX: 0, minY: 0, minZ: 0, maxX: 20, maxY: 20, maxZ: 20 }];
  snapshot.searches[0].omissions = [
    { placement: PLACED.placement, subjectUniqueId: "duct", reason: "deferred", box: DUCT },
  ];
  snapshot.coverage = [{ placement: PLACED.placement, reason: "deferred", count: 1, box: DUCT }];
  snapshot.sources[0].elements[1] = {
    elementId: 101,
    subjectUniqueId: "duct",
    outcome: "deferred",
    reason: "budget",
    hostBox: DUCT,
  };
  snapshot.focusReadings = [
    {
      subject: { documentKey: KEY, placement: PLACED.placement, subjectUniqueId: "wall" },
      status: "present",
      bounds: DUCT,
    },
  ];
  return snapshot;
};

/** Both doors: staging parses the producer snapshot; publication parses the manifest's `replay`. */
const admitted = (mutate: (s: Snapshot) => void) => {
  const snapshot = deferredDuct();
  mutate(snapshot);
  let staged = true;
  try {
    manifestOfSnapshot(snapshot, null, OBSERVED);
  } catch {
    staged = false;
  }
  const manifest = manifestOfSnapshot(deferredDuct(), null, OBSERVED) as { replay: Snapshot };
  const published = spaceObservationManifestSchema.safeParse({ ...manifest, replay: snapshot });
  return { staged, published: published.success };
};

const INVERTED = { minX: 9, minY: 4, minZ: 4, maxX: 2, maxY: 6, maxZ: 6 };
const MALFORMED_EXTENTS: ReadonlyArray<[string, unknown]> = [
  ["inverted (9,4,4)..(2,6,6)", INVERTED],
  ["{} (no coordinates)", {}],
  ["a missing maxZ", { minX: 4, minY: 4, minZ: 4, maxX: 6, maxY: 6 }],
  ["NaN minX", { ...DUCT, minX: Number.NaN }],
  ['"NaN" minX', { ...DUCT, minX: "NaN" }],
  ["infinite maxX", { ...DUCT, maxX: Number.POSITIVE_INFINITY }],
];
const EXTENT_SITES: ReadonlyArray<[string, (s: Snapshot, box: unknown) => void]> = [
  ["searched box", (s, box) => (s.searches[0].boxes = [box])],
  ["omission", (s, box) => (s.searches[0].omissions[0].box = box)],
  ["deferral gap", (s, box) => (s.coverage[0].box = box)],
  ["placed element", (s, box) => (s.sources[0].elements[1].hostBox = box)],
  ["focus reading", (s, box) => (s.focusReadings[0].bounds = box)],
  [
    "omission and placed element",
    (s, box) => {
      s.searches[0].omissions[0].box = box;
      s.sources[0].elements[1].hostBox = box;
    },
  ],
];

describe("a Space snapshot on the host's two doors", () => {
  it("admits a producer-shaped capture, a focus-only capture and unknown extents", () => {
    expect(admitted(() => {})).toEqual({ staged: true, published: true });
    expect(admitted((s) => (s.searches = []))).toEqual({ staged: true, published: true });
    expect(admitted((s) => (s.searches[0].omissions[0].box = null))).toEqual({
      staged: true,
      published: true,
    });
    expect(admitted((s) => delete s.searches[0].omissions[0].box)).toEqual({
      staged: true,
      published: true,
    });
    expect(admitted((s) => delete s.sources[0].elements[1].hostBox)).toEqual({
      staged: true,
      published: true,
    });
    expect(admitted((s) => delete s.focusReadings)).toEqual({ staged: true, published: true });
    expect(admitted((s) => delete s.coverage[0].box)).toEqual({ staged: true, published: true });
    expect(admitted((s) => (s.coverage[0].count = 35_377))).toEqual({
      staged: true,
      published: true,
    });
  });

  for (const [site, place] of EXTENT_SITES)
    for (const [name, box] of MALFORMED_EXTENTS)
      it(`refuses ${name} on the ${site}`, () => {
        expect(admitted((s) => place(s, box))).toEqual({ staged: false, published: false });
      });

  const malformed: ReadonlyArray<[string, (s: Snapshot) => void]> = [
    ["a search with no box", (s) => (s.searches[0].boxes = [])],
    ["a null box entry", (s) => (s.searches[0].boxes = [null])],
    ["an undefined detail", (s) => (s.searches[0].detail = "fine")],
    ["missing rules", (s) => delete s.searches[0].rules],
    ["null rule categories", (s) => (s.searches[0].rules.categories = null)],
    ["a null rule category", (s) => (s.searches[0].rules.categories = [null])],
    ["missing rule kinds", (s) => delete s.searches[0].rules.kinds],
    ["an undefined rule kind", (s) => (s.searches[0].rules.kinds = ["Plasma"])],
    ["a null omission entry", (s) => (s.searches[0].omissions = [null])],
    ["an undefined omission reason", (s) => (s.searches[0].omissions[0].reason = "gone")],
    ["missing omissions", (s) => delete s.searches[0].omissions],
    ["a null coverage entry", (s) => (s.coverage = [null])],
    ["a coverage gap counting nothing", (s) => (s.coverage[0].count = 0)],
    ["missing coverage", (s) => delete s.coverage],
    ["missing placed sources", (s) => delete s.sources],
    ["a null placed element", (s) => (s.sources[0].elements = [null])],
    ["an undefined element outcome", (s) => (s.sources[0].elements[1].outcome = "maybe")],
    ["missing frame", (s) => delete s.frame],
    ["another frame", (s) => (s.frame = "model-ft")],
  ];
  for (const [name, mutate] of malformed)
    it(`refuses ${name}`, () => {
      expect(admitted(mutate)).toEqual({ staged: false, published: false });
    });
});
