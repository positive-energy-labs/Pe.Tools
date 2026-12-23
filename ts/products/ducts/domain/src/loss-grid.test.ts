import { expect, it } from "vite-plus/test";

import { GridError, lookupBranchLoss, lookupGrid, toGrids } from "./loss-grid.ts";
import { grids } from "./tables.fixture.ts";

const er51 = grids["ER5-1"]!.Cb!;

it("a three-axis wire narrows to slices, a null row where the table prints none", () => {
  expect(er51).toMatchObject({ xLabel: "Qb/Qc", yLabel: "Ab/Ac", zLabel: "As/Ac" });
  expect(er51.z).toEqual([0.5, 0.75, 1]);
  expect(er51.y).toEqual([0.25, 0.5, 1]);
  expect((er51.grid as (number[] | null)[][])[0]![0]).toBeNull();
  expect(Object.keys(grids["ED5-3"]!)).toEqual(["Cb", "Cs", "Cb#2", "Cs#2"]);
  const bad = (grid: unknown) => () => toGrids({ tables: { T: { Cb: { ...er51, grid } } } });
  expect(bad([[null, [1], [1]]])).toThrow(GridError);
  expect(bad([[null, null, null], ...(er51.grid as unknown[]).slice(1)])).toThrow(
    "T Cb: grid does not match its axes",
  );
});

it("trilinear: on a node, between slices, and refusing a ragged slice outside its rows", () => {
  expect(lookupGrid(er51, 0.5, 0.5, 1)).toEqual({
    value: expect.closeTo(0.81, 12),
    notes: [],
    inputs: "Qb/Qc=0.5, Ab/Ac=0.5, As/Ac=1",
    at: { x: 0.5, y: 0.5, z: 1 },
  });
  expect(lookupGrid(er51, 0.5, 0.5, 0.875).value).toBeCloseTo((0.81 + 0.77) / 2, 12);
  const corners = [0.5, 0.6].flatMap((x) =>
    [0.5, 1].flatMap((y) => [0.75, 1].map((z) => lookupGrid(er51, x, y, z).value)),
  );
  expect(lookupGrid(er51, 0.55, 0.75, 0.875).value).toBeCloseTo(
    corners.reduce((sum, value) => sum + value, 0) / 8,
    12,
  );
  expect(() => lookupGrid(er51, 0.5, 0.25, 0.625)).toThrow(/Ab\/Ac .*outside/);
});

it("each axis refuses outside its edge", () => {
  for (const [x, y, z] of [
    [0.005, 0.5, 1],
    [1.1, 0.5, 1],
    [0.5, 0.045, 1],
    [0.5, 1.1, 1],
    [0.5, 0.5, 0.4],
    [0.5, 0.5, 1.2],
  ])
    expect(() => lookupGrid(er51, x!, y!, z!)).toThrow(/outside/);
});

it("ED5-4 refuses above a slice's last row", () => {
  const ed54 = grids["ED5-4"]!.Cb1!;
  expect(() => lookupGrid(ed54, 0.5, 0.5, 0.1)).toThrow(/outside/);
});

it("a three-axis grid needs all three inputs; a two-axis grid refuses a third", () => {
  expect(() => lookupGrid(er51, 0.5, 0.5)).toThrow("needs As/Ac");
  expect(() => lookupGrid(er51, 0.5, null, 1)).toThrow("needs Ab/Ac");
  const er55 = grids["ER5-5"]!.Cb1!;
  expect(lookupGrid(er55, 1, 1)).toMatchObject({ value: 0.45, at: { x: 1, y: 1 } });
  expect(() => lookupGrid(er55, 1, 1, 1)).toThrow("takes Qb1/Qc and Ab1/Ac only");
  expect(lookupGrid(grids["ER5-2"]!.Cb!, 0.4)).toMatchObject({
    value: expect.closeTo(0.7875, 12),
    at: { x: 0.4 },
  });
});

it("low branch flow interpolates fixed-basis loss, preserves nodes and labels off-domain estimates", () => {
  const g = {
    title: "SD5-9 Cb",
    xLabel: "Qb/Qc",
    yLabel: "Ab/Ac",
    x: [0.01, 0.1],
    y: [1],
    grid: [[9000, 80]],
  };
  const before = structuredClone(g);
  for (const x of g.x)
    expect(lookupBranchLoss(g, x, 1).value).toBeCloseTo(lookupGrid(g, x, 1).value, 8);
  const x = 0.05,
    t = (x - 0.01) / 0.09;
  expect(lookupBranchLoss(g, x, 1).value * x * x).toBeCloseTo(0.9 * (1 - t) + 0.8 * t, 10);
  expect(() => lookupBranchLoss(g, 0.005, 1)).toThrow(/outside/);
  expect(g).toEqual(before);
});

it("branch policy follows the first published interval and is continuous at its boundary", () => {
  const grid = { title: "Cb", xLabel: "Qb/Qc", x: [0.02, 0.2, 0.5], y: [1], grid: [[2500, 25, 4]] };
  expect(lookupBranchLoss(grid, 0.15, 1).value * 0.15 ** 2).toBeCloseTo(1, 10);
  expect(lookupBranchLoss(grid, 0.2 - 1e-10, 1).value).toBeCloseTo(25, 6);
  expect(lookupBranchLoss(grid, 0.2 + 1e-10, 1).value).toBeCloseTo(25, 6);
  expect(lookupBranchLoss(grid, 0.3, 1)).toEqual(lookupGrid(grid, 0.3, 1));
});
