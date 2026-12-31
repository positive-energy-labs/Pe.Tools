import { expect, test } from "vite-plus/test";
import { describeCloser, type CloserContext } from "./closer.ts";
import type { CalcFitting } from "./model.ts";
import type { CalcBlocker } from "./tiers.ts";

const fitting = (
  table: string | null,
  candidates: CalcFitting["candidates"] = [],
): CalcFitting => ({
  key: "7",
  elementId: 7,
  family: "Own Tee",
  rule: table && "junction-converging-round",
  table,
  ruleSource: table ? "matched" : "none",
  tableSource: table ? "default" : null,
  options: table ? [table] : [],
  candidates,
  lossInWg: null,
  unpriced: "refused",
  typed: null,
});
const says = (
  kind: "implausible-loss" | "not-priced",
  row: CalcFitting,
  typed: number | null,
  detail = "",
) => {
  const blocker: CalcBlocker = {
    id: `${kind}:7`,
    kind,
    elementId: 7,
    effectInWg: null,
    detail,
    closer: { kind: "ruling", note: "" },
    fitting: "7",
  };
  const context: CloserContext = {
    terminalDrop: null,
    nameOf: (id) => `tee ${id}`,
    wait: null,
    settings: { says: "", href: "" },
    fittingOf: () => row,
  };
  return describeCloser(blocker, typed, context);
};

test("an implausible result names its table and offers typing the drop", () => {
  const closer = says("implausible-loss", fitting("ED5-3"), null);
  expect(closer.refusal).toBe(
    "Priced with ED5-3, but the result was refused as implausible; type its drop in in-wg",
  );
  expect(closer.input).toEqual({ unit: "in-wg", placeholder: null });
  expect(says("implausible-loss", fitting("ED5-3"), 0.1)).toMatchObject({
    refusal: null,
    action: { kind: "drop", elementId: 7, value: 0.1 },
  });
});

test("an implausible result another table could replace says so", () => {
  const row = { ...fitting("ED5-3"), options: ["ED5-3", "ED5-4"] };
  const closer = says("implausible-loss", row, null);
  expect(closer.says).toContain("Priced with ED5-3, but the result was refused as implausible");
  expect(closer.says).toContain("choose another table or type its drop");
  expect(closer.choices).toHaveLength(1);
});

test("the fitting action keeps the blocked connector's size and velocity visible", () => {
  const detail = "Round Tee 7, 6 in branch at 509 fpm";
  const row = { ...fitting("SD5-9"), options: ["SD5-9", "SD5-10"] };
  expect(says("implausible-loss", row, null, detail).says).toContain(detail);
  expect(says("implausible-loss", row, 0.1, detail).says).toContain(detail);
});

test("a fitting no table fits keeps its words", () => {
  expect(says("not-priced", fitting(null), null).refusal).toBe(
    "No table fits this fitting; type its drop in in-wg",
  );
});

const gapOf = (gapIn: number, fittingChange = false): CalcBlocker => ({
  id: "inferred-join:1:1",
  kind: "inferred-join",
  elementId: 1,
  connector: 1,
  effectInWg: null,
  detail: "",
  closer: {
    kind: "heal",
    note: "",
    candidate: { toElementId: 2, toConnector: 0, gapIn, pair: ["1:1", "2:0"] },
  },
  proposal: {
    kind: "join",
    from: { elementId: 1, connector: 1, point: [0, 0, 0] },
    to: { elementId: 2, connector: 0, point: [gapIn / 12, 0, 0] },
    pair: ["1:1", "2:0"],
    gapIn,
    fittingChange,
    risk: "",
    assumedLegs: [],
  },
});
const joinContext: CloserContext = {
  terminalDrop: null,
  nameOf: (id) => `duct ${id}`,
  wait: null,
  settings: { says: "", href: "" },
};

test("a gap up to 6 in is treated as joined in one press, for this calculation only, with its measured gap", () => {
  const closer = describeCloser(gapOf(3.2), null, joinContext);
  expect(closer.verb).toBe("Treat as joined");
  expect(closer.action).toEqual({ kind: "rule", pair: ["1:1", "2:0"] });
  expect(closer.says).toBe(
    "for this calculation only, nothing changes in Revit · 3.2 in gap to duct 2, in line",
  );
  expect(describeCloser(gapOf(6, true), null, joinContext).says).toBe(
    "for this calculation only, nothing changes in Revit · 6.0 in gap to duct 2, offset or resized",
  );
});

test("a gap over 6 in can only be selected in Revit", () => {
  const closer = describeCloser(gapOf(35), null, joinContext);
  expect(closer).toMatchObject({
    verb: "Select in Revit",
    action: { kind: "select", ids: [1, 2] },
    secondary: null,
    crossing: null,
  });
  expect(closer.says).toBe("35.0 in gap to duct 2 is too far to treat as joined; draw it in Revit");
});

test("no join is worded as a heal", () => {
  for (const gap of [3.2, 35]) {
    const closer = describeCloser(gapOf(gap), null, joinContext);
    const { verb, says, refusal, secondary } = closer;
    expect(JSON.stringify({ verb, says, refusal, secondary })).not.toMatch(/heal/i);
  }
});
