import { expect, test } from "vite-plus/test";
import { fromRevit, size } from "../../../../examples/pods/hydronic/pages/sizing/size.mjs";

const INCHES = {
  "3/8": 9.525,
  "1/2": 12.7,
  "3/4": 19.05,
  "1 1/4": 31.75,
  "2 1/2": 63.5,
  "4": 101.6,
};
const fact = (value: number | { uniqueId: string }) => ({ state: "Value", value });
const inFeet = (mm: number) => mm / 25.4 / 12;

function read(drawnFeet: (feet: number) => number) {
  const sizes = Object.values(INCHES);
  return fromRevit(
    {
      systems: [],
      systemUniqueId: "system",
      elements: sizes.map((mm, at) => ({
        uniqueId: `pipe-${at}`,
        elementId: at,
        name: "Pipe",
        kind: "curve",
        flowCubicFeetPerSecond: fact(0.0001),
        nominalDiameterFt: fact(drawnFeet(inFeet(mm))),
        lengthFt: fact(10),
        segment: fact({ uniqueId: "steel" }),
        connectors: [],
      })),
    } as never,
    {
      segments: [
        {
          uniqueId: "steel",
          sizes: sizes.map((mm) => ({
            nominalDiameterFt: inFeet(mm),
            innerDiameterFt: inFeet(mm),
          })),
        },
      ],
    } as never,
  );
}

test("inch sizes convert to exact millimetres, for a pipe and for the sizes it comes in", () => {
  const { pipes, catalogs } = read((feet) => feet);
  expect(pipes.map(({ diameter }) => diameter)).toEqual(Object.values(INCHES));
  expect(catalogs.steel!.map(({ nominal }) => nominal)).toEqual(Object.values(INCHES));
});

test("a pipe whose stored feet differ from the catalog in the last digits still has a catalog size", () => {
  const { pipes, catalogs } = read((feet) => feet * (1 + 1e-12));
  expect(pipes.map(({ diameter }) => diameter)).toEqual(Object.values(INCHES));
  const { rows } = size(pipes, catalogs, { maxVelocity: 10, maxFriction: 100_000 }, {});
  expect(rows.map(({ status }) => status)).not.toContain("undersized");
});
