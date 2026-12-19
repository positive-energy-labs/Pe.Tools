/**
 * Maximum lateral offset over its canonical geometry (`lateral-offset.fixture.ts`): the open end
 * 1:1 faces 2:0 one inch ahead and 1.5 in off axis, a 1.803 in gap inside the 3 in auto-join gap.
 * The criterion layers default < firm < Work; only the walk's join decision reads it, and the
 * physical heal limits never do.
 */
import {
  DUCTS_DEFAULT_CRITERIA,
  type DuctsCriteriaLayer,
  type DuctsFirm,
} from "@pe/ducts-contract/duct-inputs";
import { CRITERION_WORDS, criterionLabel } from "@pe/ducts-contract/criterion-words.neutral";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";
import { toCapture } from "../capture.ts";
import { JOIN_KEY, resolveCriteria, type WorkLayer } from "../calc/inputs.ts";
import { buildCalc } from "../fans/calc/build.ts";
import { resolveInputs } from "../fans/calc/index.ts";
import { HEAL_JOIN_GAP_IN, healPlan } from "../heal.ts";
import { suggestRoster } from "../roster.ts";
import { stamped } from "../test-inputs.ts";
import { autoJoinRule, candidatesOf, connectorKey, nearOf } from "./inferred-joins.ts";
import { REVIT_FLOW_SLOT } from "./terminal-flow.ts";
import { lateralOffsetAnswers } from "./lateral-offset.canonical.ts";
import { lateralOffsetSnapshot } from "./lateral-offset.fixture.ts";

const capture = toCapture(lateralOffsetSnapshot());
const firmAt = (maxLateralOffsetIn?: number): DuctsFirm => ({
  version: "firm-test",
  criteria: {
    ...structuredClone(DUCTS_DEFAULT_CRITERIA),
    ...(maxLateralOffsetIn != null ? { maxLateralOffsetIn } : {}),
  },
  served: { maxLateralOffsetIn: maxLateralOffsetIn != null ? "firm" : "default" },
});
const workAt = (criteria?: DuctsCriteriaLayer): WorkLayer | null =>
  criteria ? stamped(criteria) : null;
const sheet = (firm: DuctsFirm, work: WorkLayer | null) => {
  const inputs = resolveInputs({
    snapshot: capture,
    firm,
    work,
    terminalFlow: { slot: REVIT_FLOW_SLOT, ref: "lateral" },
  });
  const { fans, suggestions } = suggestRoster(capture);
  return {
    inputs,
    calc: buildCalc({
      snapshot: capture,
      grids: {},
      inputs,
      roster: [...fans, ...suggestions],
      fan: { unitId: 100, portIndex: 0 },
    }),
  };
};
const ids = (calc: ReturnType<typeof sheet>["calc"]) => calc.blockers.map((b) => b.id);

it("measures the canonical pair: 1 in ahead, 1.5 in off axis, a 1.803 in gap", () => {
  const port = nearOf(capture.issues).get(connectorKey(1, 1))!.ports[0]!;
  expect(port.axialIn).toBeCloseTo(1, 9);
  expect(port.lateralIn).toBeCloseTo(1.5, 9);
  expect(port.gapIn).toBeCloseTo(1.8027756377319948, 9);
});

it("names the criterion once: maximum lateral offset, 1 in by default", () => {
  expect(CRITERION_WORDS.maxLateralOffsetIn).toBe("maximum lateral offset");
  expect(criterionLabel("maxLateralOffsetIn")).toBe("Maximum lateral offset");
  expect(DUCTS_DEFAULT_CRITERIA.maxLateralOffsetIn).toBe(1);
});

it("layers default < firm < Work, and a cleared Work cell falls back to firm", () => {
  const at = (firm: DuctsFirm, work: WorkLayer | null) =>
    resolveCriteria(work, firm).maxLateralOffsetIn;
  expect(at(firmAt(), null)).toMatchObject({ value: 1, source: "default", status: "valid" });
  expect(at(firmAt(0.75), null)).toMatchObject({
    value: 0.75,
    source: "firm",
    units: "in",
    status: "valid",
  });
  expect(at(firmAt(0.75), workAt({ maxLateralOffsetIn: 2 }))).toMatchObject({
    value: 2,
    source: "Work",
    author: "human",
  });
  expect(at(firmAt(0.75), workAt({}))).toMatchObject({ value: 0.75, source: "firm" });
});

it("blocks the offset pair at the default and firm limits and prices it under Work 2", () => {
  for (const [firm, work, limit] of [
    [firmAt(), null, 1],
    [firmAt(0.75), null, 0.75],
    [firmAt(0.75), workAt({}), 0.75],
  ] as const) {
    const { calc } = sheet(firm, work);
    expect(calc.claim.kind).toBe("incomplete");
    expect(calc.totals.requiredEspInWg).toBeNull();
    expect(ids(calc)).toContain("inferred-join:1:1");
    expect(calc.blockers.find((b) => b.id === "inferred-join:1:1")!.detail).toContain(
      `within 3 in and lateral offset within ${limit} in`,
    );
    expect(calc.notes.some((n) => n.kind === "auto-join")).toBe(false);
  }
  const { calc, inputs } = sheet(firmAt(0.75), workAt({ maxLateralOffsetIn: 2 }));
  expect(inputs.criteria.maxLateralOffsetIn).toMatchObject({ value: 2, source: "Work" });
  expect(calc.claim.kind).toBe("complete");
  expect(calc.totals.requiredEspInWg).toBe(0.180134);
  expect(ids(calc)).not.toContain("inferred-join:1:1");
  const note = "across 1.803 in (axial 1.000 in, lateral 1.500 in), default ≤3 in, lateral ≤2 in";
  expect(calc.notes.some((n) => n.kind === "auto-join" && n.text.includes(note))).toBe(true);
  expect(Object.values(calc.legs).some((leg) => leg.lossSource.ref.includes(note))).toBe(true);
});

it("decides inclusively, admits collinear ports at 0, and never joins a rejected pair", () => {
  const port = nearOf(capture.issues).get(connectorKey(1, 1))!.ports[0]!;
  const at = (lateralIn: number, maxLateralOffsetIn: number) =>
    autoJoinRule({ maxLateralOffsetIn }).accepts({ ...port, lateralIn });
  expect(at(1.5, 1.5)).toBe(true);
  expect(at(1.5, 1.4999)).toBe(false);
  expect(at(0, 0)).toBe(true);
  expect(at(1e-9, 0)).toBe(false);
  const rejected = sheet(firmAt(0.75), {
    ...workAt({ maxLateralOffsetIn: 5 })!,
    assumptions: {
      [JOIN_KEY(["1:1", "2:0"])]: {
        value: { kind: "verdict", verdict: "ignore" },
        by: "human",
        ref: "t",
      },
    },
  }).calc;
  expect(rejected.notes.some((n) => n.kind === "auto-join")).toBe(false);
  expect(rejected.totals.requiredEspInWg).toBeNull();
  const cands = candidatesOf(
    { k: "1:1", id: 1, index: 1, cls: "SupplyAir" },
    nearOf(capture.issues).get("1:1"),
    new Map([...capture.segments].map((s) => [s.id, s])),
  );
  expect(cands.map((c) => c.pair)).toEqual([["1:1", "2:0"]]);
});

it("a wider design limit never widens the physical heal: 1.5 in off axis stays unhealed", () => {
  expect(HEAL_JOIN_GAP_IN).toBe(3);
  for (const maxLateralOffsetIn of [0.75, 2, 5]) {
    sheet(firmAt(maxLateralOffsetIn), null);
    const plan = healPlan(capture);
    expect(plan.groups).toEqual([]);
    expect([...plan.hard.values()].some((h) => h.note.includes("not on one axis"))).toBe(true);
  }
});

it("one canonical answer string, which Chromium and a Revit readback must reproduce", () => {
  const answers = lateralOffsetAnswers(lateralOffsetSnapshot(), {
    fan: 100,
    upstream: 1,
    downstream: 2,
  });
  const parsed = JSON.parse(answers) as {
    name: string;
    claim: string;
    requiredEspInWg: number | null;
  }[];
  expect(parsed.map((a) => [a.name, a.claim, a.requiredEspInWg])).toEqual([
    ["default", "incomplete", null],
    ["firm", "incomplete", null],
    ["work", "complete", 0.180134],
    ["cleared", "incomplete", null],
  ]);
  if (process.env.R3_EV) writeFileSync(join(process.env.R3_EV, "node-canonical.json"), answers);
});
