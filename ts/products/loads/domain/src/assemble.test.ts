import { expect, it } from "vite-plus/test";

import { assemble } from "./assemble.ts";
import { checkHouse } from "./check-house.ts";
import { factors, house } from "./two-room-house.fixture.ts";

it("adds a system up in Form J1 order", () => {
  const [system] = assemble(house, factors).systems;
  const heating = 360 * 5 + 40 * 25 + 1.1 * 100 * 50;
  const sensible = 360 * 2 + 40 * 30 + 1.1 * 50 * 20 + 2 * 230;
  const latent = 0.68 * 50 * 30 + 2 * 200;
  expect(system!.subtotal.heatingBtuh).toBeCloseTo(heating, 9);
  expect(system!.subtotal.sensibleBtuh).toBeCloseTo(sensible, 9);
  expect(system!.subtotal.latentBtuh).toBeCloseTo(latent, 9);

  const averageGlass = (1400 + 800 + 1400) / 3;
  expect(system!.glass.hourlyBtuh).toEqual([1400, 800, 1400]);
  expect(system!.glass.adequateExposureDiversity).toBe(true);
  expect(1400).toBeLessThan(1.3 * averageGlass);

  expect(system!.total.heatingBtuh).toBeCloseTo(heating * 1.1 + 1.1 * 25 * 50, 9);
  expect(system!.total.sensibleBtuh).toBeCloseTo(sensible * 1.2 + 1.1 * 50 * 20 + 1000, 9);
  expect(system!.total.latentBtuh).toBeCloseTo(latent + 400 + 0.68 * 50 * 30, 9);
});

it("gives each room its own glass excursion, so rooms exceed the system on glass", () => {
  const report = assemble(house, factors);
  const excursion = (lines: (typeof report.rooms)[number]["lines"]) =>
    lines.find((line) => line.component === "glass-excursion")!.sensibleBtuh;
  expect(report.rooms.map((room) => excursion(room.lines))).toEqual([420, 420]);
  expect(report.rooms.map((room) => room.glass.adequateExposureDiversity)).toEqual([false, false]);
  expect(excursion(report.systems[0]!.lines)).toBe(0);
});

it("raises the rooms of a zoned system to their peak hour on line 20, after ducts", () => {
  const zoned = { ...house, systems: [{ ...house.systems[0]!, coolingControl: "zoned" as const }] };
  const report = assemble(zoned, factors);
  const sensible = (space: (typeof report.rooms)[number], component: string) =>
    space.lines.filter((line) => line.component === component).map((line) => line.sensibleBtuh);
  expect(sensible(report.rooms[0]!, "windows")).toEqual([600]);
  expect(sensible(report.rooms[0]!, "glass-excursion")).toEqual([600]);
  expect(sensible(report.zones[0]!, "glass-excursion")).toEqual([200]);
  expect(sensible(report.systems[0]!, "glass-excursion")).toEqual([0]);
  expect(sensible(report.rooms[0]!, "ducts")).toEqual([
    expect.closeTo(report.rooms[0]!.subtotal.sensibleBtuh * 0.2, 9),
  ]);
});

it("counts a garage wall as exposed unless its door stays shut", () => {
  const share = (doorOpen: "hours-a-day" | "minutes-a-day") => {
    const garage = { id: "garage", kind: "garage", doorOpen } as const;
    const wall = {
      id: "garage-wall",
      roomId: "east",
      kind: "partition-wall",
      bufferSpaceId: "garage",
      areaSquareFeet: 100,
      uValue: 0.1,
      massGroup: "B",
    } as const;
    const report = assemble(
      { ...house, bufferSpaces: [garage], surfaces: [...house.surfaces, wall] },
      {
        ...factors,
        surfaces: new Map([...factors.surfaces, [wall.id, { heating: 1, cooling: 1, trace: [] }]]),
      },
    );
    return report.rooms[0]!.lines.find((line) => line.component === "infiltration")!.trace[0]!
      .value;
  };
  expect(share("hours-a-day")).toBeCloseTo(200 / 500, 12);
  expect(share("minutes-a-day")).toBeCloseTo(100 / 400, 12);
});

it("gives a heated-only room no cooling load and its cooled neighbour all of the cooling leakage", () => {
  const [east, west] = house.rooms;
  const report = assemble({ ...house, rooms: [{ ...east!, cooled: false }, west!] }, factors);
  expect(report.rooms[0]!.total.sensibleBtuh).toBe(0);
  expect(report.rooms[0]!.total.latentBtuh).toBe(0);
  expect(report.rooms[0]!.total.heatingBtuh).toBeGreaterThan(0);
  const leakage = report.rooms[1]!.lines.find((line) => line.component === "infiltration")!;
  expect(leakage.sensibleBtuh).toBeCloseTo(1.1 * 50 * 20, 9);
  expect(leakage.heatingBtuh).toBeCloseTo(1.1 * 100 * 50 * 0.75, 9);
});

it("keeps a negative latent total and offers zero for choosing equipment", () => {
  const dry = { ...house.conditions.cooling, grainsDifference: -30 };
  const [system] = assemble(
    { ...house, conditions: { ...house.conditions, cooling: dry } },
    factors,
  ).systems;
  expect(system!.total.latentBtuh).toBeLessThan(0);
  expect(system!.latentForEquipmentBtuh).toBe(0);
});

it("splits heating between rooms without losing any, apart from system-only loads", () => {
  const report = assemble(house, factors);
  const rooms = report.rooms.reduce((sum, room) => sum + room.total.heatingBtuh, 0);
  const ventilation = report.systems[0]!.lines.find((line) => line.component === "ventilation")!;
  expect(rooms + ventilation.heatingBtuh).toBeCloseTo(report.systems[0]!.total.heatingBtuh, 9);
});

it("splits a basement wall at grade, and treats one buried under 2 ft as fully exposed", () => {
  const walls = (depthBelowGradeFeet: number) => {
    const wall = {
      id: "east-wall",
      roomId: "east",
      kind: "below-grade-wall",
      azimuthDegrees: 90,
      lengthFeet: 10,
      heightFeet: 10,
      depthBelowGradeFeet,
      aboveGradeBufferSpaceId: null,
      aboveGradeUValue: 0.1,
      belowGradeUValue: 0.05,
      massGroup: "H",
      color: "medium",
    } as const;
    const report = assemble(
      { ...house, surfaces: [wall, house.surfaces[1]!] },
      { ...factors, buriedWalls: new Map([["east-wall", { heating: 3, cooling: 0, trace: [] }]]) },
    );
    const share = report.rooms[0]!.lines.find((line) => line.component === "infiltration")!.trace;
    const rows = report.rooms[0]!.lines.filter((line) => line.component.endsWith("grade-walls"));
    return [...rows.map((line) => [line.component, line.heatingBtuh]), share[0]!.value];
  };
  expect(walls(6)).toEqual([["above-grade-walls", 100], ["below-grade-walls", 180], 40 / 340]);
  expect(walls(1.5)).toEqual([["above-grade-walls", 400], 100 / 400]);
});

it("sizes a unit that cools one room by that room's peak hour", () => {
  const [east, west] = house.rooms;
  const rooms = [east!, { ...west!, cooled: false }];
  const unit = { ...house.systems[0]!, coolingControl: "unit-for-one-room" as const };
  const report = assemble({ ...house, rooms, systems: [unit] }, factors);
  const excursion = (lines: (typeof report.rooms)[number]["lines"]) =>
    lines.find((line) => line.component === "glass-excursion")!.sensibleBtuh;
  expect(report.systems[0]!.glass.procedure).toBe("peak");
  expect(excursion(report.systems[0]!.lines)).toBe(600);
  expect(excursion(report.rooms[0]!.lines)).toBe(600);
});

it("cuts a basement window in a well out of the buried wall once it is larger than the wall above grade", () => {
  const wall = {
    id: "east-wall",
    roomId: "east",
    kind: "below-grade-wall",
    azimuthDegrees: 90,
    lengthFeet: 10,
    heightFeet: 8,
    depthBelowGradeFeet: 7,
    aboveGradeBufferSpaceId: null,
    aboveGradeUValue: 0.1,
    belowGradeUValue: 0.05,
    massGroup: "H",
    color: "medium",
  } as const;
  const basement = { ...house, surfaces: [wall, house.surfaces[1]!] };
  expect(checkHouse(basement)).toEqual([]);
  const buriedWalls = new Map([["east-wall", { heating: 3, cooling: 0, trace: [] }]]);
  const lines = assemble(basement, { ...factors, buriedWalls }).rooms[0]!.lines;
  expect(
    lines.filter((line) => line.component.endsWith("grade-walls")).map((line) => line.heatingBtuh),
  ).toEqual([(70 - 10) * 3]);
});

it("refuses to calculate with a missing rate", () => {
  expect(() => assemble(house, { ...factors, surfaces: new Map() })).toThrow(
    "No surface rate for east-wall",
  );
});

it("names each inconsistency in a house", () => {
  expect(checkHouse(house)).toEqual([]);
  const [east, west] = house.openings;
  const broken = {
    ...house,
    rooms: [{ ...house.rooms[0]!, zoneId: "attic" }, house.rooms[1]!],
    openings: [
      { ...east!, areaSquareFeet: 101 },
      { ...west!, id: east!.id },
    ],
  };
  expect(checkHouse(broken)).toEqual([
    { code: "duplicate-id", id: "east-window" },
    { code: "unknown-reference", id: "east", reference: "attic" },
    { code: "openings-larger-than-surface", id: "east-wall" },
  ]);
});
