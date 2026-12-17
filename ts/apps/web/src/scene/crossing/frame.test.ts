/**
 * Visibility cannot change answers, and the web decides no clearance. The pin builder and the engine's
 * questions have no field view state could travel in (checked by `tsc`, which typechecks this file);
 * a pin always asks the host to derive; a label says what was checked, the path, never the subject.
 */
import { describe, expect, test } from "vite-plus/test";
import {
  distanceWords,
  freeAirStart,
  measurementLabel,
  START_MARGIN_FT,
  pinContent,
  sweepAnswerSchema,
  sweepQuestion,
  sweptMeasurement,
  type ViewLeak,
  type ViewState,
} from "./frame";
import type { Point } from "./measure";

const SUBJECT = "UniqueId:rv-7";
const PROFILE = { widthFt: 1, heightFt: 1, clearanceFt: 0 };
const path: Point[] = [
  [1, 0.5, 0.5],
  [3, 0.5, 0.5],
];
const frame: Parameters<typeof pinContent>[0] = {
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
  profile: PROFILE,
  omissions: [],
};

describe("crossing pin", () => {
  test("asks the host to derive its verdict; the web never asserts one", () => {
    expect(pinContent(frame).measurement).toEqual({ derive: "clearance", clearance: PROFILE });
  });

  test("hiding the obstruction is view state: the pin and the sweep question are unchanged", () => {
    const hidden: ViewState = { hidden: new Set(["UniqueId:hanger"]), isolated: null };
    const [pin, question] = [pinContent(frame), sweepQuestion(path, PROFILE)];
    // The view changes (an element is hidden); nothing the answer reads can see it.
    void hidden;
    expect(pinContent(frame)).toEqual(pin);
    expect(sweepQuestion(path, PROFILE)).toEqual(question);
    expect(JSON.stringify([pin, question])).not.toMatch(/hidden|isolated/);
    // @ts-expect-error view state is not part of a pin: an object carrying it is refused.
    pinContent({ ...frame, hidden: hidden.hidden });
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
  });

  test("another caller's stored sample stays an estimate", () => {
    const sample = { by: "caller", valueFt: 0.75, method: "ray", verdict: "sampled-gap" } as const;
    expect(measurementLabel(sample, path)).toEqual({
      tone: "caution",
      text: "0.750 ft sampled gap along the 2.000 ft path (ray), not a clearance verdict",
    });
  });
});

describe("crossing path", () => {
  test("starts in free air off the picked face, past half the profile's diagonal and its clearance", () => {
    const profile = { widthFt: 1, heightFt: 2, clearanceFt: 0.25 };
    const start = freeAirStart({ point: [5, 0, 0.5], normal: [0, -1, 0] }, profile);
    const off = Math.hypot(1, 2) / 2 + 0.25 + START_MARGIN_FT;
    expect(start[0]).toBe(5);
    expect(start[1]).toBeCloseTo(-off, 12);
    expect(start[2]).toBe(0.5);
    // Every point of the start cap and its clearance band is clear of the face plane y = 0.
    expect(-start[1] - Math.hypot(1, 2) / 2 - 0.25).toBeGreaterThan(0);
  });
});

describe("distance words", () => {
  test("a negative distance intrudes, zero touches, only a positive one is air", () => {
    expect(distanceWords(-0.5)).toBe("; intrudes 0.500 ft");
    expect(distanceWords(0)).toBe("; touches the profile");
    expect(distanceWords(0.25)).toBe("; nearest surface 0.250 ft");
    expect(distanceWords(null)).toBe("");
  });
});

// No pin field and no scene-question field can carry view state (a type error if one appears).
const noViewLeak: [ViewLeak] extends [never] ? true : ViewLeak = true;
void noViewLeak;
