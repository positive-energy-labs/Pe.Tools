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
const says = (kind: "implausible-loss" | "not-priced", row: CalcFitting, typed: number | null) => {
  const blocker: CalcBlocker = {
    id: `${kind}:7`,
    kind,
    elementId: 7,
    effectInWg: null,
    detail: "",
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

test("a fitting no table fits keeps its words", () => {
  expect(says("not-priced", fitting(null), null).refusal).toBe(
    "No table fits this fitting; type its drop in in-wg",
  );
});
