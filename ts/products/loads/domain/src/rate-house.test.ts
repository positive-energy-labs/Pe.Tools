import type { House } from "@pe/loads-contract/house";
import { expect, it } from "vite-plus/test";

import { tables } from "./made-up-tables.fixture.ts";
import { rateHouse } from "./rate-house.ts";
import { house } from "./two-room-house.fixture.ts";

type Surface = House["surfaces"][number];
type Buffer = House["bufferSpaces"][number];
type Window = Extract<House["openings"][number], { kind: "window" }>;
type Attic = Extract<Buffer, { kind: "attic" }>;

const eastWindow = house.openings[0] as Window;
const windowRate = (changes: Partial<Window>) =>
  rateHouse({ ...house, openings: [{ ...eastWindow, ...changes }] }, tables).openings.get(
    eastWindow.id,
  )!;
const surfaceRate = (surface: Surface, bufferSpaces: House["bufferSpaces"] = []) =>
  rateHouse({ ...house, openings: [], surfaces: [surface], bufferSpaces }, tables).surfaces.get(
    surface.id,
  )!;

const HEATING_F = 50;
const COOLING_F = 20;
const EAST_SUN = 200 * 0.5 * (0.4 / 0.87);
const NORTH_SUN = 40 * 0.5 * (0.4 / 0.87);
const GLASS = 0.5 * COOLING_F;

it("rates plain glass from sun and temperature, hour by hour", () => {
  const rate = windowRate({});
  expect(rate.heating).toBe(0.5 * HEATING_F);
  expect(rate.cooling).toBeCloseTo(EAST_SUN + GLASS, 9);
  expect(rate.hourlyCooling[0]).toBeCloseTo((EAST_SUN * 0.2) / 0.5 + 0.5 * (COOLING_F - 10), 9);
  expect(rate.hourlyCooling[1]).toBeCloseTo((EAST_SUN * 0.8) / 0.5 + GLASS, 9);
});

it("applies window style, then screen, then overhang", () => {
  const overhang = { depthFeet: 3, aboveGlassTopFeet: 1, aboveGlassBottomFeet: 5 };
  const screen = { kind: "insect", side: "outside", coverage: 1 } as const;
  const both = windowRate({ style: "bay", ratedAsUnit: false, screen, overhang });
  const own = (EAST_SUN + GLASS) * 1.15 * 0.8;
  const north = (NORTH_SUN + GLASS) * 1.15 * 0.8;
  expect(both.cooling).toBeCloseTo((own + north) / 2, 9);
  expect(both.heating).toBeCloseTo(25 * 1.15, 9);
  expect(windowRate({ style: "bay" }).heating).toBe(25);

  const sunScreen = windowRate({ screen: { kind: "sun", shadingCoefficient: 0.25 } });
  expect(sunScreen.cooling).toBeCloseTo(NORTH_SUN + GLASS + 0.25 * (EAST_SUN - NORTH_SUN), 9);
});

it("takes the shade row with the closest solar gain and the same panes", () => {
  const blinds = { type: "blinds", color: "medium", slats: "45-degrees" } as const;
  const shaded = (EAST_SUN * 0.4) / 0.5;
  expect(windowRate({ internalShade: blinds }).cooling).toBeCloseTo(
    shaded * 0.3 * 1.175 + GLASS,
    9,
  );
  const half = { type: "drapes", openness: "low", coverage: 0.5 } as const;
  expect(windowRate({ internalShade: half }).cooling).toBeCloseTo(shaded * 0.7 + GLASS, 9);
});

it("shifts wall temperature by colour, design conditions and daily range, never below zero", () => {
  const wall = house.surfaces[0] as Extract<Surface, { kind: "exterior-wall" }>;
  expect(surfaceRate(wall).cooling).toBeCloseTo(0.1 * 30, 9);
  expect(surfaceRate({ ...wall, color: "dark" }).cooling).toBeCloseTo((0.1 * 30) / 0.83, 9);
  const cool = (outdoorF: number, dailyRange: "low" | "high") => {
    const cooling = { ...house.conditions.cooling, outdoorF, dailyRange };
    const conditions = { ...house.conditions, cooling };
    return rateHouse({ ...house, conditions }, tables).surfaces.get(wall.id)!.cooling;
  };
  expect(cool(90, "low")).toBeCloseTo(0.1 * (30 - 5 + 4), 9);
  expect(cool(65, "high")).toBeCloseTo(0, 9);
  expect(cool(60, "high")).toBe(0);
});

it("cools an attic one step for a radiant barrier or a fan, where the book gives credit", () => {
  const ceiling: Surface = {
    id: "ceiling",
    kind: "partition-ceiling",
    roomId: "east",
    areaSquareFeet: 100,
    uValue: 1,
    bufferSpaceId: "attic",
  };
  const under = (venting: Attic["venting"], roof: Partial<Attic["roof"]> = {}) =>
    surfaceRate(ceiling, [
      {
        id: "attic",
        kind: "attic",
        venting,
        roof: { material: "asphalt-shingle", color: "dark", radiantBarrier: false, ...roof },
      },
    ]).cooling;
  const tile = "tile-slate-or-concrete";
  expect(under("unvented", { color: "white" })).toBe(70);
  expect(under("unvented", { radiantBarrier: true })).toBe(60);
  expect(under("vented")).toBe(60);
  expect(under("fan-or-extra-vents")).toBe(50);
  expect(under("vented", { color: "white" })).toBe(50);
  expect(under("vented", { material: "metal", color: "white" })).toBe(20);
  expect(under("vented", { material: tile })).toBe(40);
  expect(under("fan-or-extra-vents", { material: tile })).toBe(40);
  expect(under("vented", { material: tile, radiantBarrier: true })).toBe(30);
});

it("finds the temperature under a floor from the crawlspace walls", () => {
  const floor: Surface = {
    id: "floor",
    kind: "partition-floor",
    roomId: "east",
    areaSquareFeet: 100,
    uValue: 0.05,
    bufferSpaceId: "crawl",
    radiantHeated: false,
  };
  const crawl = { id: "crawl", kind: "crawlspace", wallUValue: 0.2 } as const;
  const sealed = surfaceRate(floor, [{ ...crawl, vented: false }]);
  expect(sealed.heating).toBeCloseTo(0.05 * 0.5 * HEATING_F, 9);
  expect(sealed.cooling).toBeCloseTo(0.05 * 0.5 * COOLING_F, 9);
  const vented = surfaceRate(floor, [{ ...crawl, vented: true }]);
  expect(vented.heating).toBeCloseTo((0.05 * HEATING_F * 0.31) / 0.51, 9);
  const radiant = surfaceRate({ ...floor, radiantHeated: true }, [{ ...crawl, vented: false }]);
  expect(radiant.heating).toBeCloseTo(0.05 * 0.5 * (HEATING_F + 25), 9);
});

it("rates a slab by its edge until it is two feet down, then by its area", () => {
  const slab: Surface = {
    id: "slab",
    kind: "slab",
    roomId: "east",
    areaSquareFeet: 900,
    exposedPerimeterFeet: 60,
    depthBelowGradeFeet: 0,
    shortestWidthFeet: 30,
    edgeInsulation: { rValue: 5, depthFeet: 3 },
    underInsulation: { rValue: 0, widthFeet: 0 },
    radiantHeated: false,
  };
  expect(surfaceRate(slab).heating).toBeCloseTo(0.75 * HEATING_F, 9);
  const shallow = { ...slab, edgeInsulation: { rValue: 5, depthFeet: 1 } };
  expect(surfaceRate(shallow).heating).toBe(HEATING_F);
  const buried = { ...slab, depthBelowGradeFeet: 2 };
  expect(surfaceRate(buried).heating).toBeCloseTo(0.03 * HEATING_F, 9);
  expect(surfaceRate({ ...buried, shortestWidthFeet: 90 }).heating).toBeCloseTo(1, 9);
});

it("reads infiltration by tightness, with chimneys counted only for heating", () => {
  const leakage = {
    kind: "tightness",
    tightness: "average",
    fireplaces: [{ tightness: "tight" }, { tightness: "average" }],
  } as const;
  const rated = rateHouse(
    { ...house, infiltration: { ...house.infiltration, leakage } },
    tables,
  ).infiltration;
  expect(rated.heatingCfm).toBeCloseTo((0.6 * 2000) / 60 + 10 + 7, 9);
  expect(rated.coolingCfm).toBeCloseTo((0.3 * 2000) / 60, 9);
});

it("adds up duct groups, each with its own size, insulation and season", () => {
  const group = {
    table: "made",
    serves: "both",
    lookupFloorAreaSquareFeet: { heating: 2000, cooling: 2000 },
    insulationRValue: 5,
    leakage: "sealed",
    leakageTested: false,
    extent: { kind: "share", share: 0.5 },
  } as const;
  const rate = (...ducts: House["systems"][number]["ducts"]) =>
    rateHouse({ ...house, systems: [{ ...house.systems[0]!, ducts }] }, tables).ducts.get(
      "system",
    )!;
  const share = rate(group);
  expect(share.heating).toBeCloseTo(0.2 * 1.5 * 0.5, 9);
  expect(share.latentBtuh).toBeCloseTo(600 * 2 * 0.5, 9);

  const extent = { kind: "areas", supplySquareFeet: 200, returnSquareFeet: 50 } as const;
  const areas = rate({ ...group, extent });
  expect(areas.sensible).toBeCloseTo(0.2 * 1.5 * (0.7 * 0.5 + 0.3 * 0.25), 9);
  expect(areas.latentBtuh).toBeCloseTo(600 * 2 * 0.25, 9);

  const pair = rate(group, { ...group, serves: "cooling" });
  expect(pair.heating).toBeCloseTo(share.heating, 9);
  expect(pair.sensible).toBeCloseTo(2 * share.sensible, 9);
  expect(() => rate({ ...group, table: "7Z" })).toThrow("There are: made");
});
