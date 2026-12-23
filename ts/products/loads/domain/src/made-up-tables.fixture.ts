import type { Tables } from "./tables.ts";

const everyLeakage = <T>(value: T) => ({
  "not-sealed": value,
  "partially-sealed": value,
  sealed: value,
  "notably-sealed": value,
  "extremely-sealed": value,
});
const everyTightness = <T>(value: T) => ({
  tight: value,
  "semi-tight": value,
  average: value,
  "semi-loose": value,
  loose: value,
});
const facing = (peak: number, shadeLine: number) => ({
  peakSun: [peak, peak],
  averageLoad: { bare: 0.5, shaded: 0.4 },
  hourlyLoad: { bare: [0.2, 0.8], shaded: [0.1, 0.7] },
  averageShadeLine: [shadeLine, shadeLine],
  hourlyShadeLine: [
    [0, shadeLine],
    [0, shadeLine],
  ],
});
const wall = { sunlit: 30, shaded: 20 };
const flat = { at: [0, 40], values: [40, 20] };
const deck = { dark: flat, light: flat, white: flat };
const soil = { at: [0, 10], values: [1, 0.5] };
const soils = { heavyWet: soil, mixed: soil, lightDry: soil };
const space = { winterAddF: 5, summerAddF: { low: 12, medium: 8, high: 4 } };
const changes = {
  heating: everyTightness([0.6, 0.5, 0.4, 0.3, 0.2]),
  cooling: everyTightness([0.3, 0.25, 0.2, 0.15, 0.1]),
};
const leakageArea = {
  stack: [0.01, 0.02, 0.03],
  wind: Array.from({ length: 5 }, () => [0.004, 0.006, 0.008]),
};
const grid = {
  rows: [0, 100],
  columns: [1000, 3000],
  values: [
    [0.1, 0.3],
    [0.1, 0.3],
  ],
};
const factor = {
  base: grid,
  insulation: { at: [2, 8], values: [2, 1] },
  leakage: everyLeakage([1, 1]),
};

const latent = {
  base: {
    ...grid,
    rows: [10, 50],
    values: [
      [100, 300],
      [500, 1500],
    ],
  },
  leakage: everyLeakage(2),
};

export const tables: Tables = {
  glass: {
    sunLatitudes: [30, 50],
    averageShadeLineLatitudes: [30, 50],
    hourlyShadeLineLatitudes: [30, 50],
    facings: {
      north: facing(40, 0),
      northeast: facing(120, 0),
      east: facing(200, 1),
      southeast: facing(180, 1),
      south: facing(160, 2),
      southwest: facing(180, 1),
      west: facing(200, 1),
      northwest: facing(120, 0),
    },
    horizontal: facing(250, 0),
    hourlyTemperatureShift: { low: [-5, 0], medium: [-10, 0], high: [-15, 0] },
    shades: [0.3, 0.6].map((shgc) => ({
      panes: 2,
      solarHeatGainCoefficient: shgc,
      blinds: { dark: 0.9, medium: shgc, light: 0.5 },
      rollerShade: { dark: 0.9, translucent: 0.7, white: 0.5 },
      drapes: { high: 0.9, average: 0.8, low: 0.4 },
    })),
  },
  opaque: {
    doorDifference: 30,
    openFloorDifference: 15,
    wallDifference: {
      A: wall,
      B: wall,
      C: wall,
      D: wall,
      E: wall,
      F: wall,
      G: wall,
      H: wall,
      I: wall,
      J: wall,
      K: wall,
    },
    atticDifference: [70, 60, 50, 40, 30, 20],
    deckOnBeamsDifference: deck,
    deckOnJoistsDifference: deck,
    basementSlabUValue: {
      bare: { at: [20, 40], values: [0.04, 0.02] },
      insulated: { at: [20, 40], values: [0.02, 0.01] },
    },
    slabEdgeFactor: { vertical: soils, under: soils, both: soils },
  },
  spaces: {
    garage: space,
    garageUnderRooms: space,
    sunroomClear: space,
    sunroomSelective: space,
    encapsulatedAttic: {
      winter: { at: [0, 40], values: [60, 65] },
      summer: { at: [80, 100], values: [78, 80] },
    },
  },
  air: {
    floorAreaUpTo: [900, 1500, 2000, 3000],
    airChanges: { oneStory: changes, twoStory: changes, fewExposures: changes },
    fireplaceCfm: { tight: 0, "semi-tight": 10, average: 20, "semi-loose": 30, loose: 40 },
    leakageArea: { threeOrFourExposures: leakageArea, oneOrTwoExposures: leakageArea },
  },
  ducts: {
    riser: { heating: factor, sensible: factor, latent, areas: null },
    made: {
      heating: factor,
      sensible: factor,
      latent,
      areas: {
        floorAreas: [1000, 3000],
        supply: [200, 600],
        return: [100, 300],
        supplyShare: everyLeakage(0.7),
        returnShare: everyLeakage(0.3),
      },
    },
  },
};
