import { keyed } from "../../snapshot.fixture.ts";
import { expect, it } from "vite-plus/test";

import type { FanPort } from "../../roster.ts";
import { connOf, ductOf, nodeOf, type Fact, type Node } from "../../snapshot.fixture.ts";
import { toCapture } from "../../capture.ts";
import { buildCalc, calculationBasis, resolveInputs, type CalcSnapshot } from "./index.ts";
import { grids } from "../../tables.fixture.ts";
import { inputsFor, TEST_FIRM, TEST_SLOTS, TEST_WALK, cell } from "../../inputs.fixture.ts";

const round = (d: number) => ({ shape: "round" as const, size: `${d}`, diameterIn: d });
const conn = (index: number, to: [number, number] | null, d = 8) =>
  connOf(index, to, { direction: "out", ...round(d) });
const node = (id: number, kind: Node["kind"], extra: Partial<Node>) =>
  nodeOf(id, kind, { category: "", point: [0, 0, 0], ...extra });
const duct = (id: number, a: [number, number], b: [number, number]) =>
  ductOf(id, {
    ...round(8),
    lengthFt: 10,
    polyline: [
      [0, 0, 0],
      [10, 0, 0],
    ],
    connectors: [conn(0, a), conn(1, b)],
  });
const elbow = (id: number, a: [number, number], b: [number, number], facts: Fact[]) =>
  node(id, "fitting", {
    family: "Round Elbow",
    type: "1.5 D",
    partType: "Elbow",
    connectors: [conn(0, a), conn(1, b)],
    facts,
  });

const network: CalcSnapshot = {
  slots: TEST_SLOTS,
  nodes: [
    node(100, "equipment", { connectors: [conn(0, [1, 0]), conn(1, [9, 0])] }),
    elbow(
      2,
      [1, 1],
      [3, 0],
      [
        { key: "angle", value: 35, unit: "deg", provenance: "geometry" },
        { key: "centerRadius", value: 10, unit: "in", provenance: "geometry" },
      ],
    ),
    elbow(4, [3, 1], [5, 0], [{ key: "rOverD", value: 1, unit: "", provenance: "geometry" }]),
    node(6, "terminal", { connectors: [conn(0, [5, 1])] }),
    node(10, "terminal", { connectors: [conn(0, [9, 1])] }),
  ],
  segments: [
    duct(1, [100, 0], [2, 0]),
    duct(3, [2, 1], [4, 0]),
    duct(5, [4, 1], [6, 0]),
    duct(9, [100, 1], [10, 0]),
  ],
  walk: TEST_WALK,
  document: {
    title: "elbows",
    readAt: "2026-10-29",
    elapsedMs: 0,
    networkBasedCalculations: false,
  },
};
const roster: FanPort[] = [
  {
    unitId: 100,
    portIndex: 0,
    inletPortIndex: 1,
    tag: "MUAS",
    side: "supply",
    kind: "muas",
    source: "ruling",
  },
];
const calcWith = (extra: Parameters<typeof inputsFor>[1] = {}, snapshot = network) =>
  buildCalc({
    snapshot: toCapture(snapshot),
    fan: { unitId: 100, portIndex: 0 },
    roster,
    grids,
    inputs: inputsFor(snapshot, {
      endCfm: { 6: 150, 10: 150 },
      drops: { 6: 0.03, 10: 0.03 },
      ...extra,
    }),
  });

it("a 35° elbow defaults to smooth at 1.5D and discloses interpolation on the worksheet", () => {
  const snapshot = {
    ...network,
    nodes: network.nodes.map((n) =>
      n.id === 2
        ? { ...n, facts: n.facts.map((f) => (f.key === "centerRadius" ? { ...f, value: 12 } : f)) }
        : n,
    ),
  };
  const sheet = calcWith({}, snapshot);
  const row = sheet.fittings.find((f) => f.key === "2")!;
  expect(row).toMatchObject({
    table: "CD3-1",
    tableSource: "default",
    tableNote: expect.stringMatching(/default.*smooth/),
  });
  expect(row.derivation).toContain("linearly interpolated K between 30° and 45°");
  expect(row.lossInWg).toBeCloseTo(
    (1 / 8) * (0.2 + (0.4 - 0.2) / 3) * 0.075 * (150 / (Math.PI / 9) / 1097) ** 2,
    10,
  );
});

it("an explicit rule choice explains when it overrides a fitting's own Revit table", () => {
  const snapshot = {
    ...network,
    nodes: network.nodes.map((n) =>
      n.id === 4
        ? { ...n, loss: { method: "ashrae-table" as const, table: "CD3-2", fields: {} } }
        : n,
    ),
  };
  const sheet = calcWith({ choices: { "elbow-1d-le10": "CD3-21" } }, snapshot);
  const row = sheet.fittings.find((f) => f.key === "4")!;
  expect(row.tableNote).toMatch(/Work choice CD3-21.*over Revit CD3-2/);
  expect(row.derivation).toContain("explicit rule choice CD3-21 overrides Revit table CD3-2");
});

it("an elbow no rule matches is not priced, and its blocker names a census row offering the elbow rules", () => {
  const sheet = calcWith();
  expect(sheet.totals.requiredEspInWg).toBeNull();
  const blocker = sheet.blockers.find((b) => b.kind === "not-priced")!;
  expect(blocker).toMatchObject({ id: keyed("not-priced:2"), elementId: 2, fitting: "2" });
  const row = sheet.fittings.find((f) => f.key === "2")!;
  expect(row).toMatchObject({ family: "Round Elbow", rule: null, table: null, ruleSource: "none" });
  expect(row.unpriced).toMatch(/no rule matches/);
  const rule = row.candidates.find((c) => c.rule === "elbow-15d-45-le10")!;
  expect(rule.tables).toContain("CD3-3");
  expect(rule.words).toContain("1.5 D die stamped");
  expect(row.candidates.every((c) => c.rule.startsWith("elbow-"))).toBe(true);
  expect(sheet.fittings.find((f) => f.key === "4")).toMatchObject({
    rule: "elbow-1d-le10",
    table: "CD3-2",
    ruleSource: "matched",
    tableSource: "default",
  });
});

it("assigning the family a rule closes the blocker, prices the elbow on that table, and never reprices a matched elbow", () => {
  const before = calcWith().fittings.find((f) => f.key === "4")!;
  const sheet = calcWith({ assignments: { "Round Elbow": "elbow-15d-45-le10" } });
  expect(sheet.blockers).toEqual([]);
  expect(sheet.totals.requiredEspInWg).not.toBeNull();
  const row = sheet.fittings.find((f) => f.key === "2")!;
  expect(row).toMatchObject({
    rule: "elbow-15d-45-le10",
    table: "CD3-3",
    ruleSource: "assigned",
    tableSource: "default",
    unpriced: null,
  });
  expect(row.lossInWg).toBeGreaterThan(0);
  expect(sheet.legs["2:0>1"]!.lossSource).toMatchObject({ kind: "rule" });
  expect(sheet.legs["2:0>1"]!.lossSource.ref).toMatch(/^elbow-15d-45-le10 CD3-3 Co=/);
  expect(sheet.fittings.find((f) => f.key === "4")).toEqual(before);
});

it("a typed table swaps what a matched rule reads and says so", () => {
  const base = calcWith();
  const sheet = calcWith({ choices: { "elbow-1d-le10": "CD3-21" } });
  const row = sheet.fittings.find((f) => f.key === "4")!;
  expect(row).toMatchObject({
    rule: "elbow-1d-le10",
    table: "CD3-21",
    ruleSource: "matched",
    tableSource: "typed",
  });
  expect(row.options).toContain("CD3-2");
  expect(row.lossInWg).not.toBeCloseTo(base.fittings.find((f) => f.key === "4")!.lossInWg!, 6);
});

it("the resolver reads Work's ruleAssignments and per-path proposed drops with a typed source", () => {
  const inputs = resolveInputs({
    snapshot: network,
    firm: TEST_FIRM,
    work: {
      ruleAssignments: { "Round Elbow": cell("elbow-15d-45-le10") },
      assumptions: {
        [keyed("component-drop:proposed:1:1|2:0>7")]: cell({ kind: "component-drop", inWg: 0.04 }),
        "component-drop:Damper": cell({ kind: "component-drop", inWg: 0.1 }),
      },
    },
  });
  expect(inputs.assignments).toEqual({
    "Round Elbow": {
      value: "elbow-15d-45-le10",
      source: "Work",
      author: "human",
      ref: "work:test",
      units: null,
      status: "valid",
      version: null,
    },
  });
  expect(inputs.fittingDrops).toEqual({
    [keyed("proposed:1:1|2:0>7")]: {
      value: 0.04,
      source: "Work",
      author: "human",
      ref: "work:test",
      units: "in-wg",
      status: "valid",
      version: null,
    },
  });
});

it("a fitting whose flow is unknown stays in the census, unpriced under the rule it matches", () => {
  const sheet = buildCalc({
    snapshot: toCapture(network),
    fan: { unitId: 100, portIndex: 0 },
    roster,
    grids,
    inputs: inputsFor(network, { drops: { 6: 0.03, 10: 0.03 } }),
  });
  expect(sheet.blockers.some((b) => b.kind === "no-flow")).toBe(true);
  expect(sheet.fittings.map((f) => f.key).sort()).toEqual(["2", "4"]);
  expect(sheet.fittings.find((f) => f.key === "4")).toMatchObject({
    rule: "elbow-1d-le10",
    table: "CD3-2",
    ruleSource: "matched",
    lossInWg: null,
    unpriced: "its flow is unknown",
  });
  expect(sheet.blockers.filter((b) => b.kind === "not-priced")).toEqual([]);
});

it("an unreadable Work drop on a rule-matched elbow withholds the leg with its ref, never the rule's price", () => {
  const inputs = inputsFor(network, {
    endCfm: { 6: 150, 10: 150 },
    drops: { 6: 0.03, 10: 0.03 },
    assignments: { "Round Elbow": "elbow-15d-45-le10" },
  });
  const build = (components: typeof inputs.components) =>
    buildCalc({
      snapshot: toCapture(network),
      fan: { unitId: 100, portIndex: 0 },
      roster,
      grids,
      inputs: { ...inputs, components },
    });
  expect(build(inputs.components).blockers).toEqual([]);
  const sheet = build({
    ...inputs.components,
    4: {
      drop: {
        status: "invalid",
        value: null,
        source: "Work",
        author: null,
        version: null,
        units: "in-wg",
        ref: "componentDrops/4",
      },
    },
  });
  expect(sheet.totals.requiredEspInWg).toBeNull();
  expect(sheet.blockers).toHaveLength(1);
  expect(sheet.blockers[0]).toMatchObject({ elementId: 4 });
  expect(sheet.blockers[0]!.detail).toContain("componentDrops/4");
});

const basisFor = (snapshot: CalcSnapshot, extra: Parameters<typeof inputsFor>[1]) => {
  const inputs = inputsFor(snapshot, extra);
  const sheet = buildCalc({
    snapshot: toCapture(snapshot),
    fan: { unitId: 100, portIndex: 0 },
    roster,
    grids,
    inputs,
  });
  return calculationBasis(sheet, inputs);
};

const defaultFirm = {
  ...TEST_FIRM,
  served: {
    terminalDropInWg: "default",
    allowanceSupplyInWg: "default",
    allowanceReturnInWg: "default",
  },
} as const;

it("credits model inputs and counts only priced fittings, even when a blocked fitting has a table", () => {
  const snapshot = structuredClone(network);
  const terminal = snapshot.nodes.find((n) => n.id === 10)!;
  terminal.facts = [{ key: "flow", value: 150, unit: "cfm", provenance: "revit-reported" }];
  terminal.terminalDrop = {
    assignedPressureDropInWg: 0.075,
    connectorLossMethod: "SpecificLoss",
    writable: true,
  };
  const text = basisFor(snapshot, { firm: defaultFirm, endCfm: { 6: 150 } });
  expect(text).toContain("Revit supplied 1 terminal airflow and 1 terminal pressure drop.");
  expect(text).toContain("default tables (CD3-2) for 1 priced fitting.");
  expect(text).toContain("default pressure drop of 0.03 in-wg for 1 terminal.");
  expect(text).toContain("nothing added for filters, coils or dampers.");
  expect(text).toContain("1 fitting is unpriced.");
  const missing = basisFor(snapshot, { firm: defaultFirm });
  expect(missing).toContain("Airflow is missing.");
  expect(missing).not.toContain("CD3-2");
});

it("separates stored tables and an explicit zero from Pe defaults", () => {
  const snapshot = structuredClone(network);
  snapshot.nodes.find((n) => n.id === 4)!.loss = {
    method: "ashrae-table",
    table: "CD3-2",
    fields: {},
  };
  const extra = {
    firm: defaultFirm,
    endCfm: { 6: 150, 10: 150 },
    drops: { 6: 0.03, 10: 0.03 },
    assignments: { "Round Elbow": "elbow-15d-45-le10" },
    allowanceInWg: { supply: 0, return: 0 },
  };
  const mixed = basisFor(snapshot, extra);
  expect(mixed).toContain("stored tables for 1 fitting");
  expect(mixed).toContain("default tables (CD3-3) for 1 of 2 priced fittings.");
  expect(mixed).not.toContain("allowance");
  expect(
    basisFor(snapshot, { ...extra, choices: { "elbow-15d-45-le10": "CD3-3" } }),
  ).toBeUndefined();
});

it("limits an omitted allowance to the side that used the default", () => {
  const text = basisFor(network, {
    firm: { ...defaultFirm, served: { allowanceReturnInWg: "default" } },
    endCfm: { 6: 150, 10: 150 },
  });
  expect(text).toContain(
    "No return allowance supplied — nothing added for filters, coils or dampers.",
  );
});
