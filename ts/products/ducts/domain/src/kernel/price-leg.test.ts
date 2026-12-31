import { expect, it } from "vite-plus/test";

import { itWithPrivateTables, privateGrids } from "../private-tables.fixture.ts";
import { grids } from "../tables.fixture.ts";
import {
  connOf,
  ductOf,
  nodeOf,
  rect,
  type Connector as Conn,
  type Node,
} from "../snapshot.fixture.ts";
import { fittingFacts, splitTappedDuct, tapDistance } from "./fitting-facts.ts";
import { equivalentFeet, priceLeg, type PricedLeg } from "./price-leg.ts";

type Size = Pick<Conn, "shape" | "size" | "diameterIn" | "widthIn" | "heightIn">;
const round = (d: number): Size => ({ shape: "round", size: `${d}`, diameterIn: d });
const conn = (
  index: number,
  to: [number, number] | null,
  size: Size,
  kind = "end",
  point = [0, 0, 0],
) => connOf(index, to, { kind, point, direction: "out", ...size });
const node = (id: number, kind: Node["kind"], extra: Partial<Node>) =>
  nodeOf(id, kind, { category: "", point: [0, 0, 0], groupId: "g1", ...extra });
const duct = (id: number, lengthFt: number, size: Size, polyline: number[][], connectors: Conn[]) =>
  ductOf(id, { ...size, lengthFt, polyline, groupId: "g1", connectors });

const elbow = node(2, "fitting", {
  partType: "Elbow",
  connectors: [conn(0, [1, 1], round(8)), conn(1, [3, 0], round(8))],
  facts: [{ key: "rOverD", value: 1, unit: "", provenance: "geometry" }],
});
const tap = node(4, "fitting", {
  partType: "TapAdjustable",
  connectors: [conn(0, [3, 2], round(6), "curve"), conn(1, [7, 0], round(6))],
  facts: [{ key: "mainSegment", value: 3, unit: "", provenance: "geometry" }],
});
const transition = node(5, "fitting", {
  partType: "Transition",
  connectors: [{ ...conn(0, [3, 1], round(8)), direction: "in" }, conn(1, [6, 0], rect(12, 4))],
  facts: [{ key: "angle", value: 45, unit: "deg", provenance: "designer-stated" }],
});
const grille = node(6, "terminal", { connectors: [conn(0, [5, 1], rect(12, 4))] });
const terminal8 = node(8, "terminal", { connectors: [conn(0, [7, 1], round(6))] });
const duct1 = duct(
  1,
  10,
  round(8),
  [
    [0, 0, 0],
    [10, 0, 0],
  ],
  [conn(0, [100, 0], round(8), "end", [0, 0, 0]), conn(1, [2, 0], round(8), "end", [10, 0, 0])],
);
const duct3 = duct(
  3,
  12,
  round(8),
  [
    [10, 0, 0],
    [10, 12, 0],
  ],
  [
    conn(0, [2, 1], round(8), "end", [10, 0, 0]),
    conn(1, [5, 0], round(8), "end", [10, 12, 0]),
    conn(2, [4, 0], round(6), "curve", [10, 5, 0]),
  ],
);
const duct7 = duct(
  7,
  3,
  round(6),
  [
    [10, 5, 0],
    [10, 5, 3],
  ],
  [conn(0, [4, 1], round(6)), conn(1, [8, 0], round(6))],
);

const T6 = 0.09187933;
const T8 = 0.16736657;
const sum = (legs: PricedLeg[]) => legs.reduce((a, l) => a + (l.lossInWg ?? 0), 0);

it("tapDistance measures from the asserted upstream end", () => {
  expect(tapDistance(duct3, tap, duct3.connectors[0])).toBeCloseTo(5, 9);
  expect(tapDistance(duct3, tap, duct3.connectors[1])).toBeCloseTo(7, 9);
});

it("splits a tapped duct into Cs legs (passed) and a Cb leg (left by)", () => {
  const passed = splitTappedDuct({
    duct: duct3,
    upstream: duct3.connectors[0],
    upstreamCfm: 300,
    taps: [{ tap, branchCfm: 100 }],
  });
  expect(passed.map((p) => p.kind)).toEqual(["friction", "tap-straight", "friction"]);
  expect(passed[0]).toMatchObject({ lengthFt: 5, cfm: 300 });
  expect(passed[1]).toMatchObject({
    leg: "Cs",
    flows: { through: 300, branch: 100, upstreamMain: 300, downstreamMain: 200 },
    atFt: 5,
  });
  expect(passed[2]).toMatchObject({ lengthFt: 7, cfm: 200 });
  const left = splitTappedDuct({
    duct: duct3,
    upstream: duct3.connectors[0],
    upstreamCfm: 300,
    taps: [{ tap, branchCfm: 100 }],
    leaveBy: 4,
  });
  expect(left.map((p) => p.kind)).toEqual(["friction", "tap-branch"]);
  expect(left[1]).toMatchObject({
    leg: "Cb",
    flows: { through: 100, branch: 100, upstreamMain: 300, downstreamMain: 200 },
  });
  expect(
    splitTappedDuct({
      duct: duct3,
      upstream: duct3.connectors[0],
      upstreamCfm: 300,
      taps: [{ tap, branchCfm: 0 }],
    }).map((p) => p.kind),
  ).toEqual(["friction", "friction"]);
});

it.each([0, 1])("signed branch flow changes only after the tap from end %s", (end) => {
  for (const branchCfm of [-100, 100]) {
    const split = splitTappedDuct({
      duct: duct3,
      upstream: duct3.connectors[end],
      upstreamCfm: 300,
      taps: [{ tap, branchCfm }],
    });
    expect(split[0]).toMatchObject({ kind: "friction", lengthFt: end === 0 ? 5 : 7, cfm: 300 });
    expect(split[2]).toMatchObject({
      kind: "friction",
      lengthFt: end === 0 ? 7 : 5,
      cfm: 300 - branchCfm,
    });
    expect(split[1]).toMatchObject({
      kind: "tap-straight",
      flows: {
        branch: 100,
        upstreamMain: branchCfm > 0 ? 300 : 400,
        downstreamMain: branchCfm > 0 ? 200 : 300,
      },
    });
  }
});

itWithPrivateTables(
  "prices the synthetic network leg by leg to the independently computed totals",
  () => {
    const common = [
      priceLeg({ kind: "duct", segment: duct1, lengthFt: 10, cfm: 300 }, privateGrids),
      priceLeg(
        {
          kind: "fitting",
          fitting: elbow,
          facts: fittingFacts({
            fitting: elbow,
            inlet: elbow.connectors[0],
            outlet: elbow.connectors[1],
          }),
          flows: { through: 300 },
          leg: "C",
        },
        privateGrids,
      ),
      priceLeg({ kind: "duct", segment: duct3, lengthFt: 5, cfm: 300 }, privateGrids),
    ];
    expect(common.map((l) => l.lossInWg)).toEqual([
      expect.closeTo(0.0152039, 6),
      expect.closeTo(0.0110481, 6),
      expect.closeTo(0.007602, 6),
    ]);
    expect(common[1]!.source).toMatchObject({
      kind: "rule",
      rule: "elbow-1d-le10",
      table: "CD3-2",
      coefficient: expect.closeTo(0.24, 6),
    });
    const tapFacts = fittingFacts({
      fitting: tap,
      inlet: tap.connectors[0],
      outlet: undefined,
      main: duct3,
    });
    expect(tapFacts.takeoff).toBe(true);
    const t6 = [
      ...common,
      priceLeg(
        {
          kind: "fitting",
          fitting: tap,
          facts: tapFacts,
          flows: { through: 300, branch: 100, upstreamMain: 300, downstreamMain: 200 },
          leg: "Cs",
        },
        privateGrids,
      ),
      priceLeg({ kind: "duct", segment: duct3, lengthFt: 7, cfm: 200 }, privateGrids),
      priceLeg(
        {
          kind: "fitting",
          fitting: transition,
          facts: fittingFacts({
            fitting: transition,
            inlet: transition.connectors[0],
            outlet: transition.connectors[1],
          }),
          flows: { through: 200 },
          leg: "C",
        },
        privateGrids,
      ),
      priceLeg(
        { kind: "drop", element: grille, cfm: 200, inWg: 0.05, source: "parameter" },
        privateGrids,
      ),
    ];
    expect(t6.every((l) => l.unpriced == null)).toBe(true);
    expect(t6[3]!.lossInWg).toBeCloseTo(0.0027961, 6);
    expect(t6[5]!.source).toMatchObject({ kind: "rule", rule: "trx-grille", table: "SR4-3" });
    expect(sum(t6)).toBeCloseTo(T6, 7);
    const t8 = [
      ...common,
      priceLeg(
        {
          kind: "fitting",
          fitting: tap,
          facts: tapFacts,
          flows: { through: 100, branch: 100, upstreamMain: 300, downstreamMain: 200 },
          leg: "Cb",
        },
        privateGrids,
      ),
      priceLeg({ kind: "duct", segment: duct7, lengthFt: 3, cfm: 100 }, privateGrids),
      priceLeg(
        { kind: "drop", element: terminal8, cfm: 100, inWg: 0.08, source: "typed" },
        privateGrids,
      ),
    ];
    expect(t8[3]!.source).toMatchObject({
      kind: "rule",
      rule: "tap-std",
      table: "SD5-9",
      coefficient: expect.closeTo(3.15333, 4),
    });
    expect(t8[3]!.lossInWg).toBeCloseTo(0.0509751, 6);
    expect(sum(t8)).toBeCloseTo(T8, 7);
    const eq = equivalentFeet(t8);
    expect(eq[0]).toBe(10);
    expect(eq[1]).toBeCloseTo(0.0110481 / (0.0152039 / 10 / 1), 1);
    expect(eq[5]).toBeNull();
  },
);

it("counts a pressure-gaining fitting as 0 ft and keeps its signed loss", () => {
  const duct: PricedLeg = {
    kind: "duct",
    elementId: 1,
    lossInWg: 0.0000585,
    velocityFpm: 144,
    source: {
      kind: "friction",
      f: 0.03,
      roughnessFt: 0.0003,
      hydraulicDiameterFt: 0.5,
      rateInWgPer100Ft: 0.000585,
    },
    unpriced: null,
    lengthFt: 10,
  };
  const rule = (id: number, lossInWg: number, coefficient: number): PricedLeg => ({
    kind: "fitting",
    elementId: id,
    lossInWg,
    velocityFpm: 144,
    source: {
      kind: "rule",
      rule: "tap-converging-rect",
      table: "ER5-1",
      coefficient,
      pv: 0.001292,
      inputs: { res: "Cb", x: 0.1, xLabel: "Qb/Qc" },
      notes: [],
    },
    unpriced: null,
  });
  const legs = [duct, rule(2, -0.003423, -2.649), rule(3, 0.000585, 0.45)];
  const eq = equivalentFeet(legs);
  expect(eq[0]).toBe(10);
  expect(eq[1]).toBe(0);
  expect(eq[2]).toBeCloseTo(100, 6);
  expect(legs[1]!.lossInWg).toBe(-0.003423);
});

it("names why a leg is unpriced: a table not loaded, a tap with no branch flow, a missing drop", () => {
  const tapFacts = fittingFacts({
    fitting: tap,
    inlet: tap.connectors[0],
    outlet: undefined,
    main: duct3,
  });
  expect(
    priceLeg(
      {
        kind: "fitting",
        fitting: tap,
        facts: tapFacts,
        flows: { through: 300, branch: 0, upstreamMain: 300, downstreamMain: 300 },
        leg: "Cs",
      },
      grids,
    ).unpriced,
  ).toMatch(/no branch flow/);
  const facts = fittingFacts({
    fitting: elbow,
    inlet: elbow.connectors[0],
    outlet: elbow.connectors[1],
  });
  expect(
    priceLeg({ kind: "fitting", fitting: elbow, facts, flows: { through: 300 }, leg: "C" }, {})
      .unpriced,
  ).toBe("CD3-2 Co is not loaded");
  expect(
    priceLeg(
      {
        kind: "fitting",
        fitting: elbow,
        facts,
        flows: { through: 300 },
        leg: "C",
        statedInWg: 0.02,
      },
      {},
    ),
  ).toMatchObject({ lossInWg: 0.02, source: { kind: "drop", source: "typed" } });
  expect(
    priceLeg(
      {
        kind: "drop",
        element: grille,
        cfm: 200,
        inWg: null,
        source: "firm default",
        isDefault: true,
      },
      grids,
    ).unpriced,
  ).toMatch(/no drop/);
});

itWithPrivateTables(
  "CD3-11 on a fitting overrides the elbow default and interpolates by diameter",
  () => {
    const fitting = {
      ...elbow,
      loss: { method: "ashrae-table" as const, table: "CD3-11", fields: {} },
    };
    const facts = fittingFacts({
      fitting,
      inlet: fitting.connectors[0],
      outlet: fitting.connectors[1],
    });
    const leg = priceLeg(
      { kind: "fitting", fitting, facts, flows: { through: 200 }, leg: "C" },
      privateGrids,
    );
    const c = 0.08 + ((8 - 6) / (9 - 6)) * (0.06 - 0.08);
    expect(leg.source).toMatchObject({ kind: "rule", table: "CD3-11" });
    expect(leg.lossInWg).toBeCloseTo(c * 0.075 * (200 / (Math.PI / 9) / 1097) ** 2, 10);
  },
);

it.each([
  ["CD3-13", 60, 0.21, 0.16],
  ["CD3-14", 45, 0.17, 0.13],
  ["CD3-18", 30, 0.59, 0.56],
] as const)(
  "reads Revit %s Co at 8 in between the 6 and 9 in columns",
  (table, angle, at6, at9) => {
    const fitting = { ...elbow, loss: { method: "ashrae-table" as const, table, fields: {} } };
    const facts = {
      ...fittingFacts({ fitting, inlet: fitting.connectors[0], outlet: fitting.connectors[1] }),
      rOverD: 1.5,
      angleDeg: angle,
    };
    const leg = priceLeg(
      { kind: "fitting", fitting, facts, flows: { through: 200 }, leg: "C" },
      {
        [table]: { Co: { title: table, xLabel: "D, in.(mm)", x: [6, 9], grid: [at6, at9] } },
      },
    );
    const coefficient = at6 + ((8 - 6) / (9 - 6)) * (at9 - at6);
    expect(leg.source).toMatchObject({ kind: "rule", table });
    expect(leg.lossInWg).toBeCloseTo(coefficient * 0.075 * (200 / (Math.PI / 9) / 1097) ** 2, 10);
  },
);

itWithPrivateTables(
  "SD5-10 on a round tee uses Cb and Cs at equal areas and 50% of inlet flow",
  () => {
    const fitting = node(22, "fitting", {
      partType: "Tee",
      loss: { method: "ashrae-table", table: "SD5-10", fields: {} },
      connectors: [
        [-1, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
      ].map((facing, i) => ({ ...conn(i, null, round(8)), facing })),
    });
    for (const [out, res, coefficient] of [
      [1, "Cs", 0.2],
      [2, "Cb", 2.98],
    ] as const) {
      const facts = fittingFacts({
        fitting,
        inlet: fitting.connectors[0],
        outlet: fitting.connectors[out],
      });
      const p = priceLeg(
        {
          kind: "fitting",
          fitting,
          facts,
          flows: { through: 150, branch: 150, upstreamMain: 300, downstreamMain: 150 },
          leg: "C",
        },
        privateGrids,
      );
      expect(p.source).toMatchObject({ table: "SD5-10", inputs: { res, x: 150 / 300, y: 1 } });
      expect(p.lossInWg).toBeCloseTo(coefficient * 0.075 * (150 / (Math.PI / 9) / 1097) ** 2, 10);
    }
  },
);

const smallElbow = (angle: number, radius: number, type: string, stored?: string, diameter = 8) => {
  const fitting = {
    ...elbow,
    type,
    family: "Round Elbow",
    ...(stored ? { loss: { method: "ashrae-table" as const, table: stored, fields: {} } } : {}),
    connectors: elbow.connectors.map((c) => ({ ...c, diameterIn: diameter })),
  };
  const facts = {
    ...fittingFacts({ fitting, inlet: fitting.connectors[0], outlet: fitting.connectors[1] }),
    rOverD: radius,
    angleDeg: angle,
  };
  return { kind: "fitting" as const, fitting, facts, flows: { through: 200 }, leg: "C" as const };
};

it.each([1, 1.5])(
  "interpolates smooth %sD loss linearly in angle between published nodes",
  (radius) => {
    const loss = (angle: number) => priceLeg(smallElbow(angle, radius, "Round"), grids).lossInWg!;
    const base = loss(90);
    expect(base).toBeGreaterThan(0);
    expect(loss(35)).toBeCloseTo(base * (0.2 + (0.4 - 0.2) / 3), 10);
    expect(loss(52.5)).toBeCloseTo((base * (0.4 + 0.7)) / 2, 10);
    expect(loss(45)).toBeCloseTo(
      ((radius === 1 ? 0.8 : 0.6) / 8) * 0.075 * (200 / (Math.PI / 9) / 1097) ** 2,
      10,
    );
  },
);

it("respects stored and explicit construction before defaulting to smooth", () => {
  const tables = {
    ...grids,
    "CD3-16": grids["CD3-4"]!,
    "CD3-13": grids["CD3-4"]!,
    "CD3-18": grids["CD3-4"]!,
  };
  expect(priceLeg(smallElbow(45, 1, "1 D"), tables).source).toMatchObject({
    table: "CD3-4",
  });
  expect(priceLeg(smallElbow(30, 1.5, "Mitered"), tables).source).toMatchObject({
    table: "CD3-18",
  });
  expect(priceLeg(smallElbow(60, 1.5, "3-Gore"), tables).source).toMatchObject({ table: "CD3-13" });
  const stored = smallElbow(60, 1.5, "Smooth", "CD3-13");
  expect(priceLeg(stored, tables).source).toMatchObject({ table: "CD3-13" });
  expect(priceLeg(stored, tables, { "elbow-15d-60-le10": "CD3-16" }).source).toMatchObject({
    table: "CD3-16",
  });
  expect(priceLeg(smallElbow(35, 1.5, "5 Gore"), tables).unpriced).toMatch(/construction/);
  expect(priceLeg(smallElbow(35, 1.5, "Smooth", "CD3-9"), tables).unpriced).toMatch(
    /Revit table CD3-9/,
  );
  const dormant = {
    ...stored,
    fitting: {
      ...stored.fitting,
      loss: { method: "not-defined" as const, table: "CD3-13", fields: {} },
    },
  };
  expect(priceLeg(dormant, tables).source).toMatchObject({ table: "CD3-1" });
  const missingK = { ...tables, "CR3-1": {} };
  expect(priceLeg(smallElbow(60, 1.5, "Round"), missingK).source).toMatchObject({
    table: "CD3-13",
    standIn: expect.stringMatching(/stand-in/),
  });
  expect(priceLeg(smallElbow(35, 1.5, "Round"), missingK).unpriced).toMatch(/CR3-1 K/);
  for (const d of [2, 12])
    expect(priceLeg(smallElbow(35, 1.5, "Round", undefined, d), tables).lossInWg).toBeNull();
});

const teeLeg = (
  sizes: Size[],
  inlet: number,
  outlet: number,
  q: number,
  common: number,
  converging = false,
) => {
  const fitting = node(27, "fitting", {
    partType: "Tee",
    connectors: [
      [-1, 0, 0],
      [1, 0, 0],
      [0, 1, 0],
    ].map((facing, i) => ({ ...conn(i, null, sizes[i]!), facing })),
  });
  const facts = fittingFacts({
    fitting,
    inlet: fitting.connectors[inlet],
    outlet: fitting.connectors[outlet],
    converging,
  });
  return {
    kind: "fitting" as const,
    fitting,
    facts,
    flows: { through: q, branch: q, upstreamMain: common, downstreamMain: common - q },
    leg: "C" as const,
  };
};

it("uses the walked arm's flow and Pv on both supply and return bullhead tees", () => {
  for (const converging of [false, true])
    for (const [arm, q] of [
      [0, 800],
      [1, 200],
    ] as const) {
      const input = teeLeg([round(8), round(8), round(8)], 2, arm, q, 1000, converging);
      const x = q / 1000;
      const c = converging ? 1 - 0.02 / x ** 2 : 0.2 + 0.25 / x ** 2;
      const p = priceLeg(input, grids);
      expect(p.source).toMatchObject({
        table: converging ? "ED5-4" : "SD5-18",
        inputs: { res: "Cb1", x, y: 1 },
      });
      expect(p.lossInWg).toBeCloseTo(c * 0.075 * (q / (Math.PI / 9) / 1097) ** 2, 10);
    }
  const unequal = teeLeg([round(8), round(6), round(8)], 2, 1, 200, 1000, true);
  expect(priceLeg(unequal, grids).unpriced).toMatch(/no rule/);
  const fast = teeLeg([round(8), round(8), round(8)], 2, 0, 1600, 2000, true);
  expect(priceLeg(fast, grids).implausible?.reasons).toContain("velocity");
});

it("uses SR5-15 on a rectangular bullhead and refuses an oversized SR5-5 branch", () => {
  const sizes = [rect(4, 24), rect(4, 24), rect(8, 24)];
  const tables = { "SR5-15": grids["SD5-18"]! };
  const p = priceLeg(teeLeg(sizes, 2, 1, 300, 300), tables);
  expect(p.source).toMatchObject({ table: "SR5-15", inputs: { res: "Cb1", x: 1, y: 0.5 } });
  expect(p.lossInWg).toBeCloseTo((0.2 + 0.25 * 0.5 ** 2) * 0.075 * (450 / 1097) ** 2, 10);
  const outside = priceLeg(teeLeg(sizes, 0, 2, 300, 300), tables);
  expect(outside.lossInWg).toBeNull();
  expect(outside.unpriced).toMatch(/SR5-5.*Ab\/Ac 2/);
});

itWithPrivateTables(
  "a high SD5-9 branch loss identifies both sections and their own velocities",
  () => {
    const p = priceLeg(teeLeg([round(8), round(8), round(6)], 0, 2, 100, 1100), privateGrids);
    expect(p.lossInWg).toBeNull();
    expect(p.implausible?.reasons).toEqual(["drop"]);
    expect(p.unpriced).toContain(
      "Round Tee 27, 8 in common at 3151 fpm (1100 cfm), 6 in branch at 509 fpm (100 cfm)",
    );
    expect(p.unpriced).toContain("SD5-9 Cb");
  },
);
