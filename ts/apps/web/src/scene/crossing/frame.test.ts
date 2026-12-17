/**
 * Visibility cannot change answers. The gap is pure geometry over the scene and the path; the pin
 * builder and the scene question have no field view state could travel in (checked by `tsc`, which
 * typechecks this file), and an object carrying view state is refused at compile time.
 */
import { describe, expect, test } from "vite-plus/test";
import { SceneMeshes, type Bounds, type SceneInstance } from "@pe/web-kernel/scene/types";
import {
  measurementLabel,
  pinContent,
  sweepAnswerSchema,
  sweptMeasurement,
  type ViewLeak,
  type ViewState,
} from "./frame";
import { pathLength, sampleCrossing, SAMPLE_METHOD, type Point } from "./measure";

/** Twelve triangles of an axis-aligned box, as PSC1 stores them (unindexed float32 xyz). */
function boxTriangles(b: Bounds): number[] {
  const c = (i: number): Point => [
    i & 1 ? b.maxX : b.minX,
    i & 2 ? b.maxY : b.minY,
    i & 4 ? b.maxZ : b.minZ,
  ];
  const faces = [
    [0, 1, 3, 2],
    [4, 6, 7, 5],
    [0, 4, 5, 1],
    [2, 3, 7, 6],
    [0, 2, 6, 4],
    [1, 5, 7, 3],
  ];
  return faces.flatMap(([a, b2, c2, d]) => [a!, b2!, c2!, a!, c2!, d!].flatMap((i) => [...c(i)]));
}
function scene(boxes: Record<string, Bounds>) {
  const positions: number[] = [];
  const instances: SceneInstance[] = Object.entries(boxes).map(([key, b], i) => {
    const firstVertex = positions.length / 3;
    positions.push(...boxTriangles(b));
    return {
      key,
      revitId: i + 1,
      documentKey: "doc",
      linkInstanceId: null,
      uniqueId: key,
      categoryId: null,
      category: "Generic",
      focus: i === 0,
      firstVertex,
      vertexCount: 36,
    };
  });
  const all = Object.values(boxes);
  const bounds = {
    minX: Math.min(...all.map((b) => b.minX)),
    minY: Math.min(...all.map((b) => b.minY)),
    minZ: Math.min(...all.map((b) => b.minZ)),
    maxX: Math.max(...all.map((b) => b.maxX)),
    maxY: Math.max(...all.map((b) => b.maxY)),
    maxZ: Math.max(...all.map((b) => b.maxZ)),
  };
  return new SceneMeshes(new Float32Array(positions), bounds, instances);
}
const box = (minX: number, maxX: number): Bounds => ({
  minX,
  maxX,
  minY: 0,
  maxY: 1,
  minZ: 0,
  maxZ: 1,
});

const SUBJECT = "UniqueId:rv-7";
const world = scene({
  [SUBJECT]: box(0, 1),
  "UniqueId:hanger": box(1.75, 1.8),
  "UniqueId:beam": box(3, 4),
});
const path: Point[] = [
  [1, 0.5, 0.5],
  [3, 0.5, 0.5],
];

describe("crossing gap", () => {
  test("is the first surface the path meets after leaving the subject", () => {
    const sample = sampleCrossing(world, SUBJECT, path);
    expect(sample.met).toBe("UniqueId:hanger");
    expect(sample.valueFt).toBeCloseTo(0.75, 6);
    expect(sample).toMatchObject({ verdict: "sampled-gap", method: SAMPLE_METHOD });
  });

  test("reaches the path end when nothing intrudes, and never claims a full verdict", () => {
    const open = scene({ [SUBJECT]: box(0, 1), "UniqueId:beam": box(3, 4) });
    const short: Point[] = [path[0]!, [2.5, 0.5, 0.5]];
    const sample = sampleCrossing(open, SUBJECT, short);
    expect(sample.valueFt).toBeCloseTo(pathLength(short), 6);
    expect(sample).toMatchObject({ met: null, verdict: "sampled-gap" });
  });

  test("a path picked onto the obstruction meets it, on either side of its float32 surface", () => {
    const open = scene({ [SUBJECT]: box(0, 1), "UniqueId:beam": box(3, 4) });
    for (const endX of [3 - 4e-5, 3, 3 + 4e-5]) {
      const picked: Point[] = [path[0]!, [endX, 0.5, 0.5]];
      const sample = sampleCrossing(open, SUBJECT, picked);
      expect(sample.met).toBe("UniqueId:beam");
      expect(sample.valueFt).toBeCloseTo(Math.min(2, endX - 1), 6);
    }
  });

  test("hiding the intruder is view state: the measurement and the pin are unchanged", () => {
    const hidden: ViewState = { hidden: new Set(["UniqueId:hanger"]), isolated: null };
    const before = pinContent({ ...frame, sample: sampleCrossing(world, SUBJECT, path) });
    // The view changes (an element is hidden); nothing the answer reads can see it.
    void hidden;
    const after = pinContent({ ...frame, sample: sampleCrossing(world, SUBJECT, path) });
    expect(after).toEqual(before);
    expect(JSON.stringify(after)).not.toMatch(/hidden|isolated/);
    // @ts-expect-error view state is not part of a pin: an object carrying it is refused.
    pinContent({ ...frame, sample: sampleCrossing(world, SUBJECT, path), hidden: hidden.hidden });
  });

  test("a swept pin asks the host to derive its verdict; the web never asserts one", () => {
    const sample = sampleCrossing(world, SUBJECT, path);
    expect(pinContent({ ...frame, sample, profile: PROFILE }).measurement).toEqual({
      derive: "clearance",
      clearance: PROFILE,
    });
  });
});

describe("measurement label", () => {
  test("says what was checked, the path and its profile, never that the subject is clear", () => {
    // A path 15 ft from its subject: the engine's clear is true of the path, not of the subject.
    const far: Point[] = [
      [16, 0.5, 0.5],
      [18, 0.5, 0.5],
    ];
    const answer = sweepAnswerSchema.parse({ verdict: "full-clear", minClearanceFt: null });
    const label = measurementLabel(sweptMeasurement(answer, PROFILE), far);
    expect(label).toEqual({
      tone: "done",
      text: "The 2.000 ft path, swept 1 × 1 ft with 0 ft clearance: clear, no surface within the profile and clearance anywhere along it",
    });
    expect(label.text).not.toMatch(/subject|rv-7/i);
    const blocked = sweptMeasurement(
      { ...answer, verdict: "full-blocked", minClearanceFt: -0.25 },
      PROFILE,
    );
    expect(measurementLabel(blocked, far).text).toMatch(/: blocked; intrudes 0\.250 ft$/);
    const partial = sweptMeasurement({ ...answer, verdict: "sampled-gap" }, PROFILE);
    expect(measurementLabel(partial, far).tone).toBe("caution");
    expect(measurementLabel(sampleCrossing(world, SUBJECT, path), path)).toMatchObject({
      tone: "caution",
      text: expect.stringMatching(
        /^0\.750 ft sampled gap along the 2\.000 ft path .*not a clearance verdict$/,
      ),
    });
  });
});

const PROFILE = { widthFt: 1, heightFt: 1, clearanceFt: 0 };
const frame: Omit<Parameters<typeof pinContent>[0], "sample"> = {
  selection: {
    basis: {
      key: "doc",
      source: "doc",
      fence: { incarnationId: "i", openId: "o", keyEpoch: 1 },
      revision: 1,
    },
    observationId: "a".repeat(64),
  },
  scene: "b".repeat(64),
  subject: SUBJECT,
  path,
  stationFt: 1,
  section: { kind: "plane", axis: "z", offset: 0.5, keep: "below" },
  camera: { kind: "orbit", pivot: [0, 0, 0], yaw: 1, elev: 0.5, zoom: 1 },
  omissions: [],
  profile: null,
};

// No pin field and no scene-question field can carry view state (a type error if one appears).
const noViewLeak: [ViewLeak] extends [never] ? true : ViewLeak = true;
void noViewLeak;
