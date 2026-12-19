/**
 * Visibility cannot change answers. The crossing path starts in free air off the subject's outward
 * face normal, the pin builder always asks the host to derive clearance, and neither pins nor scene
 * questions have any field view state could travel in (checked at compile time by `ViewLeak`).
 */
import { describe, expect, test } from "vite-plus/test";
import type { DocumentKey } from "@pe/host-contracts/agent";
import { elementIndex } from "@pe/web-kernel/element-index";
import { OBSERVED } from "#/scene/design";
import { sceneQuestion } from "#/scene/picture/read";
import { sceneFocusRequest } from "#/scene/scene-source";
import {
  distanceWords,
  freeAirStart,
  measurementLabel,
  pathLength,
  pinContent,
  pointAt,
  START_MARGIN_FT,
  sweepAnswerSchema,
  sweptMeasurement,
  type Point,
  type ViewLeak,
  type ViewState,
} from "./frame";

const SUBJECT = "UniqueId:rv-7";
const PROFILE = { widthFt: 1, heightFt: 1, clearanceFt: 0 };
const path: Point[] = [
  [1 + Math.hypot(1, 1) / 2 + START_MARGIN_FT, 0.5, 0.5],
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
    observationIds: ["a".repeat(64), "b".repeat(64)],
  },
  scene: "b".repeat(64),
  subject: SUBJECT,
  path,
  stationFt: 0.5,
  section: { kind: "plane", axis: "z", offset: 0.5, keep: "below" },
  camera: { kind: "orbit", pivot: [0, 0, 0], yaw: 1, elev: 0.5, zoom: 1 },
  omissions: [],
  profile: PROFILE,
};

describe("crossing geometry & pin contract", () => {
  test("freeAirStart offsets off the subject face past half-diagonal + clearance + margin", () => {
    const start = freeAirStart(
      { point: [1, 0.5, 0.5], normal: [1, 0, 0] },
      { widthFt: 1, heightFt: 1, clearanceFt: 0.25 },
    );
    expect(start[0]).toBeCloseTo(1 + Math.hypot(1, 1) / 2 + 0.25 + START_MARGIN_FT, 9);
    expect(start[1]).toBe(0.5);
    expect(start[2]).toBe(0.5);
    expect(pointAt([start, [5, 0.5, 0.5]], 0)).toEqual(start);
    expect(pathLength([start, [5, 0.5, 0.5]])).toBeCloseTo(5 - start[0], 9);
  });

  test("hiding an obstruction is view state: pin content is unchanged and always host-derived", () => {
    const hidden: ViewState = { hidden: new Set(["UniqueId:hanger"]), isolated: null };
    const before = pinContent(frame);
    void hidden;
    const after = pinContent(frame);
    expect(after).toEqual(before);
    expect(JSON.stringify(after)).not.toMatch(/hidden|isolated/);
    expect(after.measurement).toEqual({ derive: "clearance", clearance: PROFILE });
    // @ts-expect-error view state is not part of a pin: an object carrying it is refused.
    pinContent({ ...frame, hidden: hidden.hidden });
  });

  test("sceneQuestion uses direct picture live and forwards unresolved ids on History/proposed", () => {
    const elements = elementIndex([{ elementId: 101, uniqueId: "uid-101" }]);
    const req = sceneFocusRequest([101, 202], false, 10, "meshes");
    expect(sceneQuestion("doc-a" as DocumentKey, 5, req, elements, null, OBSERVED)).toEqual({
      kind: "direct",
      document: "doc-a",
      revision: 5,
      request: req,
    });

    const ask = sceneQuestion("doc-a" as DocumentKey, 5, req, elements, "pt-1", OBSERVED);
    expect(ask).not.toBeNull();
    expect(ask!.kind).toBe("query");
    const scene = (ask as Extract<NonNullable<typeof ask>, { kind: "query" }>).request.question
      .scene as { focus: { subjectUniqueId: string }[]; unresolvedElementIds?: number[] };
    expect(scene.focus.map((f) => f.subjectUniqueId)).toEqual(["uid-101"]);
    expect(scene.unresolvedElementIds).toEqual([202]);

    // Even when ALL element IDs are unresolved on a dated ask, it is still forwarded (never silently null).
    const allMissing = sceneQuestion(
      "doc-a" as DocumentKey,
      5,
      sceneFocusRequest([303], false, 10, "overview"),
      elements,
      "pt-1",
      OBSERVED,
    );
    expect(allMissing).not.toBeNull();
    const missingScene = (allMissing as Extract<NonNullable<typeof allMissing>, { kind: "query" }>)
      .request.question.scene as { focus: unknown[]; unresolvedElementIds?: number[] };
    expect(missingScene.focus).toEqual([]);
    expect(missingScene.unresolvedElementIds).toEqual([303]);
  });
});

describe("measurement label & distance wording", () => {
  test("says what was checked, uses intrudes/touches wording, never calls the subject clear", () => {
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
    expect(distanceWords(-0.5)).toBe("; intrudes 0.500 ft");
    expect(distanceWords(0)).toBe("; touches the profile");
    expect(distanceWords(0.125)).toBe("; nearest surface 0.125 ft");

    const partial = sweptMeasurement({ ...answer, verdict: "sampled-gap" }, PROFILE);
    expect(measurementLabel(partial, far).tone).toBe("caution");
  });
});

// No pin field and no scene-question field can carry view state (a type error if one appears).
const noViewLeak: [ViewLeak] extends [never] ? true : ViewLeak = true;
void noViewLeak;
