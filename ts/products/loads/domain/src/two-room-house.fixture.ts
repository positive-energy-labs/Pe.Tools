import type { House } from "@pe/loads-contract/house";

import type { Factors } from "./assemble.ts";

const room = {
  zoneId: "zone",
  heated: true,
  cooled: true,
  volumeAboveGradeCubicFeet: 1000,
  applianceSensibleBtuh: 0,
  applianceLatentBtuh: 0,
};
const wall = { kind: "exterior-wall", uValue: 0.1, massGroup: "B", color: "medium" } as const;
const window = {
  kind: "window",
  style: "standard",
  ratedAsUnit: true,
  panes: 2,
  uValue: 0.5,
  solarHeatGainCoefficient: 0.4,
  internalShade: null,
  screen: null,
  overhang: null,
} as const;

export const house: House = {
  conditions: {
    latitudeDegrees: 40,
    elevationFeet: 0,
    soil: { texture: "heavy", moisture: "wet" },
    heating: { outdoorF: 20, indoorF: 70 },
    cooling: { outdoorF: 95, indoorF: 75, grainsDifference: 30, dailyRange: "medium" },
  },
  systems: [
    {
      id: "system",
      name: "System",
      coolingControl: "single-zone",
      ducts: [],
      blowerHeatBtuh: 1000,
      pipeLossBtuh: 0,
      humidificationBtuh: 0,
      moistureMigrationBtuh: 0,
    },
  ],
  zones: [{ id: "zone", name: "Zone", systemId: "system" }],
  rooms: [
    { ...room, id: "east", name: "East", floorAreaSquareFeet: 100, occupants: 2 },
    { ...room, id: "west", name: "West", floorAreaSquareFeet: 300, occupants: 0 },
  ],
  bufferSpaces: [],
  surfaces: [
    { ...wall, id: "east-wall", roomId: "east", areaSquareFeet: 100, azimuthDegrees: 90 },
    { ...wall, id: "west-wall", roomId: "west", areaSquareFeet: 300, azimuthDegrees: 270 },
  ],
  openings: [
    { ...window, id: "east-window", surfaceId: "east-wall", areaSquareFeet: 20 },
    { ...window, id: "west-window", surfaceId: "west-wall", areaSquareFeet: 20 },
  ],
  infiltration: {
    storiesAboveGrade: 1,
    exposures: "three-or-four",
    leakage: {
      kind: "leakage-area",
      at4PascalsSquareInches: 50,
      shieldingClass: 4,
      winterWindMph: 15,
      summerWindMph: 7.5,
      fireplaces: [],
    },
  },
  ventilation: [
    {
      id: "fresh-air",
      exhaustCfm: 50,
      supply: { kind: "return-duct", systemId: "system", cfm: 50 },
      recovery: { heatingSensible: 0.5, coolingSensible: 0, coolingLatent: 0 },
    },
  ],
};

const wallRate = { heating: 5, cooling: 2, trace: [] };
export const factors: Factors = {
  surfaces: new Map([
    ["east-wall", wallRate],
    ["west-wall", wallRate],
  ]),
  buriedWalls: new Map(),
  openings: new Map([
    ["east-window", { heating: 25, cooling: 30, hourlyCooling: [60, 20, 10], trace: [] }],
    ["west-window", { heating: 25, cooling: 30, hourlyCooling: [10, 20, 60], trace: [] }],
  ]),
  infiltration: { heatingCfm: 100, coolingCfm: 50 },
  ducts: new Map([["system", { heating: 0.1, sensible: 0.2, latentBtuh: 400 }]]),
};
