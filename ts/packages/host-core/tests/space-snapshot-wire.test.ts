/**
 * Staging (`manifestOfSnapshot`) and publication (`spaceObservationManifestSchema`) admit exactly the
 * snapshots Pe.Space's `SnapshotDefect` admits. Every supplied extent (searched box, omission,
 * deferral gap, placed element, focus reading) needs six finite, ordered coordinates; an absent one
 * stays unknown. Every coverage gap counts at least one element and at most Int32's maximum, the
 * deferrals together fit one count, and a capture that searched omits each placement it defers. Rules, entries, enums and the top-level coverage, sources and frame must be present.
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
    expect(admitted((s) => (s.coverage[0].count = 2_147_483_647))).toEqual({
      staged: true,
      published: true,
    });
    // A focus-only capture's deferral has no search to omit it from.
    expect(
      admitted((s) => {
        s.searches = [];
        s.coverage[0].box = null;
      }),
    ).toEqual({ staged: true, published: true });
    // IFC direct-picture meshes never enter persisted observation evidence: both host doors refuse "ifc-mesh".
    const ifcChunk = {
      sha256: "a".repeat(64),
      byteLength: 128,
      key: {
        sourceDocumentKey: KEY,
        uniqueId: "wall",
        versionGuid: "v1",
        representation: "ifc-mesh",
      },
    };
    const ifcSnapshot = deferredDuct();
    ifcSnapshot.chunks = [ifcChunk];
    ifcSnapshot.sources[0].elements[0].outcome = "approximate";
    ifcSnapshot.sources[0].elements[0].chunkSha256 = ifcChunk.sha256;
    expect(() => manifestOfSnapshot(ifcSnapshot, null, OBSERVED)).toThrow();
    const baseManifest = manifestOfSnapshot(deferredDuct(), null, OBSERVED) as Record<
      string,
      unknown
    >;
    expect(
      spaceObservationManifestSchema.safeParse({
        ...baseManifest,
        chunks: [
          {
            sha256: ifcChunk.sha256,
            sizeBytes: ifcChunk.byteLength,
            sourceDocumentKey: KEY,
            uniqueId: "wall",
            versionGuid: "v1",
            representation: "ifc-mesh",
          },
        ],
      }).success,
    ).toBe(false);
  });

  // Pe.Space reads `int Count`: a JSON integer in positive Int32 range, never coerced.
  for (const [name, count] of [
    ["2147483648 (past Int32)", 2_147_483_648],
    ["1.5", 1.5],
    ['the string "1"', "1"],
    ["-1", -1],
  ] as const)
    it(`refuses a coverage count of ${name}`, () => {
      expect(admitted((s) => (s.coverage[0].count = count))).toEqual({
        staged: false,
        published: false,
      });
    });

  // The integrity hold's probe: a deferral gap with no deferral omission claims its search covered
  // what it deferred, and a disjoint clean capture once composed it to full-clear.
  const unpaired: ReadonlyArray<[string, (s: Snapshot) => void]> = [
    ["with empty omissions", (s) => (s.searches[0].omissions = [])],
    [
      "of unknown extent with empty omissions",
      (s) => {
        s.searches[0].omissions = [];
        delete s.coverage[0].box;
      },
    ],
    [
      "whose only omission is approximate",
      (s) => (s.searches[0].omissions[0].reason = "approximate"),
    ],
    [
      "whose omission is on another placement",
      (s) =>
        (s.searches[0].omissions[0].placement = {
          ...s.searches[0].omissions[0].placement,
          linkUniqueId: "7c3e9a1f-2b4d-4f6a-8e0c-1d5b7a9f3e21-000a1b2c",
        }),
    ],
  ];
  for (const [name, mutate] of unpaired)
    it(`refuses a deferral gap ${name}`, () => {
      expect(admitted(mutate)).toEqual({ staged: false, published: false });
    });

  it("refuses deferrals no coverage count can carry", () => {
    expect(
      admitted((s) => {
        s.coverage[0].count = 2_147_483_647;
        s.coverage.push({ ...s.coverage[0], count: 7 });
      }),
    ).toEqual({ staged: false, published: false });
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
