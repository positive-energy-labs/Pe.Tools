import { sealRhvacFile } from "@pe/host-internal/rhvac-file";
import { expect, it } from "vite-plus/test";
import { rhvacAssemblies, rhvacInputs } from "./rhvac-inputs.ts";

const surface = (kind: string, cells: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(cells).map(([field, value]) => [`${kind}${field}`, value]));
const room = {
  Identifier: 9,
  Number: 3,
  Description: "A",
  SystemNumber: 1,
  ZoneNumber: 1,
  Length: 200,
  Width: 1,
  Height: 9,
  PeopleNumber: 2,
  LightingWatts: 0,
  EquipmentSensible: 0,
  EquipmentLatent: 0,
  VentilationCFM: 0,
  CFMSupplyCooling: 80,
  CFMSupplyActual: null,
  FloorLength: [0],
  FloorWidth: [0],
  FloorPerimeter: [0],
  FloorDescription: [""],
  FloorUValue: [0],
  RoofLength: null,
  RoofDescription: null,
  DoorWidth: [],
  DoorDescription: [],
  ...surface("Wall", {
    Length: [10, 0, 12],
    Height: [9, 0, 9],
    Direction: [3],
    Description: ["w", "", "w"],
    UValue: [0.05, 0, 0.05],
  }),
  ...surface("Glass", {
    Width: [3, 4],
    Height: [5, 5],
    Reference: [1, 3],
    Description: ["g", "h"],
    UValue: [0.3, 0.4],
    SHGC: [0.2, 0.25],
    Occurrences: [2],
  }),
};
const file = (row: Record<string, unknown>) =>
  sealRhvacFile({
    schemaVersion: 1,
    source: { sha256: "a".repeat(64) },
    tables: {
      Room: { rows: [row] },
      System: {
        rows: [{ Number: 1, Description: null, CalculatedHeatingLoad: 5, CalculatedX: null }],
      },
    },
  });

it("reads a list's dropped tail as the field's default, not as its last value", () => {
  const [read] = rhvacInputs(file(room), "a.r10").rooms;
  expect(read!.glass.map(({ occurrences }) => occurrences)).toEqual([2, 1]);
  expect(read!.walls.map(({ index1, direction }) => [index1, direction])).toEqual([
    [1, 3],
    [3, 0],
  ]);
  expect(read!.floors).toEqual([]);
  expect(read!.loads).toEqual({ cfmSupplyCooling: 80 });
});

it("lists each assembly once and carries system results", () => {
  expect(rhvacAssemblies(file(room), "a.r10")).toEqual({
    sourceFile: "a.r10",
    floors: [],
    roofs: [],
    walls: [{ name: "w", uValue: 0.05 }],
    glass: [
      { name: "g", uValue: 0.3, shgc: 0.2 },
      { name: "h", uValue: 0.4, shgc: 0.25 },
    ],
    doors: [],
  });
  expect(rhvacInputs(file(room), "a.r10").systems).toEqual([
    { number: 1, name: "", calculatedHeatingLoad: 5 },
  ]);
});

it("refuses a column it could not decode instead of dropping the surfaces", () => {
  const broken = file({ ...room, WallLength: { binary: "Yw==" } });
  expect(() => rhvacInputs(broken, "a.r10")).toThrow("WallLength cannot be read");
});
