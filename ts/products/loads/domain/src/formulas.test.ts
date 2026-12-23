import { expect, it } from "vite-plus/test";

import { altitudeFactor, latentAirBtuh, sensibleAirBtuh } from "./air.ts";
import {
  cfmFromAirChanges,
  infiltrationCfm,
  leakageAreaSquareInches,
  pressureAdjustedCfm,
} from "./infiltration.ts";
import { interpolate, interpolateGrid, interpolateWithin } from "./interpolate.ts";

it("reproduces the worked example in ACCA Technical Reference Note 2016-1", () => {
  const cfm50 = cfmFromAirChanges(3, 14_336 + 10_560);
  expect(cfm50).toBeCloseTo(1244.8, 6);

  const test = { cfm: cfm50, pascals: 50, exponent: 0.65, elevationFeet: 1000 };
  const leakageArea = leakageAreaSquareInches(test);
  expect(leakageArea / cfm50).toBeCloseTo(0.054, 3);

  const twoStory = { stack: 0.0299, wind: 0.0051 };
  const heating = infiltrationCfm(67.2, twoStory, 76, 15);
  const cooling = infiltrationCfm(67.2, twoStory, 15, 7.5);
  expect(heating).toBeCloseTo(124.3, 1);
  expect(Math.abs(cooling - 57.8)).toBeLessThan(0.25);

  expect(altitudeFactor(955)).toBeCloseTo(0.97, 2);
  expect(Math.round(sensibleAirBtuh(0.97, 124.3, 76))).toBe(10_080);
  expect(Math.round(sensibleAirBtuh(0.97, 57.8, 15))).toBe(925);
  expect(Math.round(latentAirBtuh(0.97, 57.8, 38))).toBe(1449);
});

it("raises infiltration under exhaust, lowers it under supply, and never goes below zero", () => {
  expect(pressureAdjustedCfm(100, 50, 50)).toBe(100);
  expect(pressureAdjustedCfm(100, 80, 0)).toBeCloseTo((1000 + 80 ** 1.5) ** 0.67, 9);
  expect(pressureAdjustedCfm(100, 0, 80)).toBeCloseTo((1000 - 80 ** 1.5) ** 0.67, 9);
  expect(pressureAdjustedCfm(100, 0, 150)).toBe(0);
});

it("interpolates between printed values, and past them only when asked to", () => {
  expect(interpolate([10, 20, 40], [1, 2, 6], 30)).toBe(4);
  expect(interpolate([10, 20, 40], [1, 2, 6], 10)).toBe(1);
  expect(interpolate([10, 20, 40], [1, 2, 6], 40)).toBe(6);
  const grid = [
    [0, 10],
    [100, 110],
  ];
  expect(interpolateGrid([0, 1], [0, 1], grid, 0.5, 0.5)).toBe(55);
  expect(interpolate([10, 20, 40], [1, 2, 6], 0)).toBe(0);
  expect(interpolate([10, 20, 40], [1, 2, 6], 50)).toBe(8);
  expect(interpolateWithin([10, 20, 40], [1, 2, 6], 0)).toBe(1);
  expect(interpolateWithin([10, 20, 40], [1, 2, 6], 50)).toBe(6);
});
