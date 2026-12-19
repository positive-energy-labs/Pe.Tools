/**
 * `maxLateralOffsetIn` over the canonical laterally-offset pair (1.0 in ahead, 1.5 in off-axis):
 * the engine default and a firm 0.75 hold the join, a staged 2 auto-joins and prices the fan, and
 * no value widens the physical repair limit. Geometry neighbourhoods come from C# `DuctHealth`.
 */
import { CRITERION_WORDS, criterionLabel } from "@pe/ducts-contract/criterion-words.neutral";
import {
  DUCTS_CRITERIA_CELLS,
  DUCTS_DEFAULT_CRITERIA,
  type DuctsFirm,
} from "@pe/ducts-contract/duct-inputs";
import { ductsFanCalcSchema } from "@pe/ducts-contract/fans/fan-calc-data";
import { expect, it } from "vite-plus/test";
import { toCapture } from "../../capture.ts";
import { resolveInputs, type WorkLayer } from "../../calc/inputs.ts";
import { healPlan } from "../../heal.ts";
import { LATERAL_OFFSET_FAN, lateralOffsetSnapshot } from "../../lateral-offset.fixture.ts";
import { suggestRoster } from "../../roster.ts";
import { stamped } from "../../test-inputs.ts";
import { autoJoinRule } from "../../kernel/inferred-joins.ts";
import { buildCalc } from "./build.ts";
import { mintWriteRequest } from "./write-request.ts";

const capture = toCapture(lateralOffsetSnapshot());
// The roster the host derives from the capture's own port directions.
const rosterOf = (snapshot: typeof capture) => {
  const { fans, suggestions } = suggestRoster(snapshot);
  return [...fans, ...suggestions];
};
const base = (maxLateralOffsetIn?: number): DuctsFirm => ({
  version: "lateral",
  criteria: {
    ...DUCTS_DEFAULT_CRITERIA,
    ...(maxLateralOffsetIn != null ? { maxLateralOffsetIn } : {}),
  },
  served: maxLateralOffsetIn != null ? {} : { maxLateralOffsetIn: "default" },
});
const price = (firm: DuctsFirm, work: WorkLayer = {}) => {
  const inputs = resolveInputs({ snapshot: capture, firm, work });
  const calc = ductsFanCalcSchema.parse(
    buildCalc({
      snapshot: capture,
      grids: {},
      inputs,
      roster: rosterOf(capture),
      fan: LATERAL_OFFSET_FAN,
    }),
  );
  return { inputs, calc };
};
const blockerAt = (calc: ReturnType<typeof price>["calc"]) =>
  calc.blockers.find((b) => b.kind === "inferred-join" && b.elementId === 1 && b.connector === 1);

it("C# measures the canonical pair at 1.000 in ahead, 1.500 in off-axis", () => {
  const near = capture.issues.find((i) => i.kind === "open-end" && i.elementId === 1)?.near;
  const p = near?.ports.find((x) => x.elementId === 2 && x.connector === 0);
  expect(p?.axialIn).toBeCloseTo(1.0, 9);
  expect(p?.lateralIn).toBeCloseTo(1.5, 9);
  expect(p?.gapIn).toBeCloseTo(1.8027756377319948, 9);
  expect(p?.facingDot).toBeCloseTo(-1, 12);
  expect(p?.partnerVacant).toBe(true);
});

it("declares the criterion once: shared scalar, inches, default 1, human words", () => {
  expect(DUCTS_DEFAULT_CRITERIA.maxLateralOffsetIn).toBe(1);
  expect(DUCTS_CRITERIA_CELLS.maxLateralOffsetIn).toMatchObject({
    unit: "in",
    initial: 1,
    layer: ["maxLateralOffsetIn"],
  });
  expect(DUCTS_CRITERIA_CELLS.maxLateralOffsetIn.value.safeParse(-0.01).success).toBe(false);
  expect(DUCTS_CRITERIA_CELLS.maxLateralOffsetIn.value.safeParse(Infinity).success).toBe(false);
  expect(DUCTS_CRITERIA_CELLS.maxLateralOffsetIn.value.safeParse(0).success).toBe(true);
  expect(CRITERION_WORDS.maxLateralOffsetIn).toBe("maximum lateral offset");
  expect(criterionLabel("maxLateralOffsetIn")).toBe("Maximum lateral offset");
});

it("boundary: inclusive limit, zero keeps collinear joins, a rejected pair never joins", () => {
  // The C#-measured pair, with its lateral offset varied around each limit.
  const measured = capture.issues
    .find((i) => i.kind === "open-end" && i.elementId === 1)!
    .near!.ports.find((x) => x.elementId === 2 && x.connector === 0)!;
  const port = { ...measured, lateralIn: 1.5 };
  expect(autoJoinRule({ maxLateralOffsetIn: 1.5 }).accepts(port)).toBe(true);
  expect(autoJoinRule({ maxLateralOffsetIn: 1.4999 }).accepts(port)).toBe(false);
  expect(autoJoinRule({ maxLateralOffsetIn: 0 }).accepts({ ...port, lateralIn: 0 })).toBe(true);
  expect(autoJoinRule({ maxLateralOffsetIn: 0 }).accepts({ ...port, lateralIn: 1e-9 })).toBe(false);
  expect(autoJoinRule({ maxLateralOffsetIn: 5 }).accepts({ ...port, lateralIn: null })).toBe(false);
  const rejected = price(base(0.75), {
    ...stamped({ maxLateralOffsetIn: 5 }),
    assumptions: {
      "join:1:1|2:0": {
        value: { kind: "verdict", verdict: "ignore" },
        by: "human",
        ref: "work:test",
      },
    },
  });
  expect(rejected.calc.notes.some((n) => n.kind === "auto-join")).toBe(false);
  expect(rejected.calc.totals.requiredEspInWg).toBeNull();
});

it("engine default 1 in and firm 0.75 in hold the join with the limit named", () => {
  for (const [firm, value, source] of [
    [base(), 1, "default"],
    [base(0.75), 0.75, "firm"],
  ] as const) {
    const { inputs, calc } = price(firm);
    expect(inputs.criteria.maxLateralOffsetIn).toMatchObject({
      value,
      source,
      units: "in",
      status: "valid",
    });
    expect(calc.claim.kind).not.toBe("complete");
    expect(calc.totals.requiredEspInWg).toBeNull();
    expect(calc.notes.some((n) => n.kind === "auto-join")).toBe(false);
    expect(blockerAt(calc)?.detail).toContain(`within 3 in and lateral offset within ${value} in`);
  }
});

it("a staged 2 in auto-joins, completes the claim and prices 0.180134 in-wg; clearing reverts", () => {
  const firm = base(0.75);
  const { inputs, calc } = price(firm, stamped({ maxLateralOffsetIn: 2 }));
  expect(inputs.criteria.maxLateralOffsetIn).toMatchObject({
    value: 2,
    source: "Work",
    author: "human",
  });
  expect(blockerAt(calc)).toBeUndefined();
  expect(calc.claim.kind).toBe("complete");
  expect(calc.totals.requiredEspInWg).toBeCloseTo(0.180134, 6);
  expect(Number(calc.totals.requiredEspInWg!.toFixed(6))).toBe(0.180134);
  const note = calc.notes.find((n) => n.kind === "auto-join");
  expect(note?.text).toContain("across 1.803 in");
  expect(note?.text).toContain("default ≤3 in, lateral ≤2 in");
  const blocked = price(firm);
  expect(blocked.calc.basis).not.toBe(calc.basis);
  expect(blocked.inputs.criteria.maxLateralOffsetIn).toMatchObject({ value: 0.75, source: "firm" });
  expect(blockerAt(blocked.calc)).toBeDefined();
});

it("no lateral limit widens the native repair: 0 groups, not on one axis", () => {
  for (const maxLateralOffsetIn of [1, 2, 5]) {
    // Repair planning takes no design criteria at all; pricing at a wide limit cannot reach it.
    price(base(0.75), stamped({ maxLateralOffsetIn }));
    const plan = healPlan(capture);
    expect(plan.groups).toEqual([]);
    expect([...plan.hard.values()].map((h) => h.note).join("\n")).toContain("not on one axis");
  }
});

it("write preparation: firm 0.75 refuses to mint, Work 2 mints the 0.180134 in-wg equipment write", () => {
  const prepare = (work: WorkLayer) => {
    // A fresh capture, as write preparation reads one: nothing from the priced sheets above is reused.
    const fresh = toCapture(lateralOffsetSnapshot());
    const input = {
      snapshot: fresh,
      grids: {},
      inputs: resolveInputs({ snapshot: fresh, firm: base(0.75), work }),
      roster: rosterOf(fresh),
      fan: LATERAL_OFFSET_FAN,
    };
    const sheet = buildCalc(input);
    if (sheet.claim.kind !== "complete") return { refused: sheet.claim.kind, request: null };
    const { request } = mintWriteRequest(sheet.claim, sheet, input, {
      appliedAt: fresh.document.readAt,
      slots: fresh.slots,
      peerClaims: new Map(),
      rulings: {},
      storeDeletes: {},
    });
    return { refused: null, request };
  };
  const firm = prepare({});
  expect(firm.refused).not.toBeNull();
  expect(firm.request).toBeNull();
  const work = prepare(stamped({ maxLateralOffsetIn: 2 }));
  expect(work.refused).toBeNull();
  expect(work.request?.equipment).toHaveLength(1);
  expect(work.request?.equipment[0]?.id).toBe(100);
  expect(Number(work.request!.equipment[0]!.externalStaticInWg.toFixed(6))).toBe(0.180134);
});
