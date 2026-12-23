import type { House, HouseSurface } from "@pe/loads-contract/house";

import { interpolate, interpolateWithin } from "./interpolate.ts";
import { type Rate, step } from "./rate.ts";
import { isBuried } from "./surface-areas.ts";
import type { Tables } from "./tables.ts";

type Buffer = House["bufferSpaces"][number];
type Roof = Extract<HouseSurface, { kind: "roof-ceiling" }>["roof"];
type MassGroup = keyof Tables["opaque"]["wallDifference"];
type Side =
  | { readonly kind: "wall"; readonly massGroup: MassGroup }
  | { readonly kind: "ceiling" | "door" | "glass" }
  | { readonly kind: "floor"; readonly uValue: number; readonly radiantHeated: boolean };
interface Difference {
  readonly heating: number;
  readonly cooling: number;
  readonly reference: string;
}

const TABLE_COOLING_DIFFERENCE_F = 20;
const DAILY_RANGE_SHIFT_F = { low: 4, medium: 0, high: -5 } as const;
const MEDIUM_WALL = 0.83;
const WALL_COLOR = { light: 0.65 / MEDIUM_WALL, medium: 1, dark: 1 / MEDIUM_WALL } as const;
const RADIANT_FLOOR_F = 25;
const FLOOR_TO_CRAWL_WALL_AREA = 4;
const LEAKY_CRAWL_U = 0.11;
const BARE_CRAWL_WALL_U = 0.3;
const EDGE_INSULATION_FEET = 3;
const UNDER_INSULATION_FEET = 4;
const INSULATED_BASEMENT_SLAB_R = 3;

function roofLevel({ material, color }: Roof) {
  if (material === "tile-slate-or-concrete") return { dark: 3, light: 4, white: 5 }[color];
  if (material === "wood-shake") return 2;
  if (color === "dark") return 1;
  return color === "white" && (material === "metal" || material === "membrane") ? 5 : 2;
}

function atticLevel({ venting, roof }: Extract<Buffer, { kind: "attic" }>) {
  const level = venting === "unvented" ? 0 : roofLevel(roof);
  const fanCounts =
    venting === "fan-or-extra-vents" && roof.material !== "tile-slate-or-concrete" && level < 5;
  return Math.min(5, level + (roof.radiantBarrier || fanCounts ? 1 : 0));
}

const DECK_FINISH = ["dark", "dark", "light", "light", "white", "white"] as const;

export function opaqueRates(house: House, tables: Tables) {
  const { heating, cooling, soil } = house.conditions;
  const { opaque, spaces } = tables;
  const heatingDifference = heating.indoorF - heating.outdoorF;
  const coolingDifference = cooling.outdoorF - cooling.indoorF;
  const conditionShift =
    coolingDifference - TABLE_COOLING_DIFFERENCE_F + DAILY_RANGE_SHIFT_F[cooling.dailyRange];
  const outside = (base: number, reference: string): Difference => ({
    heating: heatingDifference,
    cooling: Math.max(0, base + conditionShift),
    reference,
  });
  const airAt = (winterF: number, summerF: number, reference: string): Difference => ({
    heating: heating.indoorF - winterF,
    cooling: summerF - cooling.indoorF,
    reference,
  });
  const buffers = new Map(house.bufferSpaces.map((buffer) => [buffer.id, buffer]));

  const crawlShare = (
    space: Extract<Buffer, { kind: "crawlspace" | "basement" }>,
    floorUValue: number,
  ) => {
    const leaky = space.vented || space.wallUValue > BARE_CRAWL_WALL_U;
    const wall = space.wallUValue + (leaky ? LEAKY_CRAWL_U : 0);
    return wall / (wall + FLOOR_TO_CRAWL_WALL_AREA * floorUValue);
  };
  const floorOver = (spaceId: string) => {
    const floors = house.surfaces.flatMap((surface) =>
      surface.kind === "partition-floor" && surface.bufferSpaceId === spaceId ? [surface] : [],
    );
    if (floors.length === 0)
      throw new Error(`No floor over ${spaceId}, so its temperature is unknown`);
    const area = floors.reduce((sum, floor) => sum + floor.areaSquareFeet, 0);
    return floors.reduce((sum, floor) => sum + floor.areaSquareFeet * floor.uValue, 0) / area;
  };

  const across = (spaceId: string, side: Side): Difference => {
    const space = buffers.get(spaceId);
    if (!space) throw new Error(`No buffer space ${spaceId}`);
    switch (space.kind) {
      case "attic": {
        const level = atticLevel(space);
        return outside(opaque.atticDifference[level]!, `Table 4A, 16${"ABCDEF"[level]}`);
      }
      case "encapsulated-attic": {
        const { winter, summer } = spaces.encapsulatedAttic;
        return airAt(
          interpolate(winter.at, winter.values, heating.outdoorF),
          interpolate(summer.at, summer.values, cooling.outdoorF),
          "Table 4E",
        );
      }
      case "garage": {
        if (space.doorOpen === "hours-a-day") {
          if (side.kind === "wall")
            return outside(
              opaque.wallDifference[side.massGroup].garage,
              `Table 4B, ${side.massGroup}`,
            );
          if (side.kind === "door") return outside(opaque.doorDifference, "Table 4A, 11");
          if (side.kind === "glass")
            return airAt(heating.outdoorF, cooling.outdoorF, "Worksheet A");
          return outside(opaque.openFloorDifference, "Table 4A, 20");
        }
        const add = space.underConditionedSpace ? spaces.garageUnderRooms : spaces.garage;
        return airAt(
          heating.outdoorF + add.winterAddF,
          cooling.outdoorF + add.summerAddF[cooling.dailyRange],
          "Table 4C",
        );
      }
      case "sunroom": {
        const add = space.glass === "clear" ? spaces.sunroomClear : spaces.sunroomSelective;
        return airAt(
          heating.outdoorF + add.winterAddF,
          cooling.outdoorF + add.summerAddF[cooling.dailyRange],
          "Table 4D",
        );
      }
      case "known-temperature":
        return airAt(space.winterF, space.summerF, "Section 18-5");
      case "crawlspace":
      case "basement": {
        const share = crawlShare(space, side.kind === "floor" ? side.uValue : floorOver(spaceId));
        const radiant = side.kind === "floor" && side.radiantHeated ? RADIANT_FLOOR_F : 0;
        return {
          heating: share * (heatingDifference + radiant) - radiant,
          cooling: share * coolingDifference,
          reference: "Table 4A, 19",
        };
      }
    }
  };

  const conducted = (uValue: number, difference: Difference, radiantHeated = false): Rate => {
    const heatingF = difference.heating + (radiantHeated ? RADIANT_FLOOR_F : 0);
    return {
      heating: uValue * heatingF,
      cooling: uValue * difference.cooling,
      trace: [
        step("U-value", uValue, "Btu/h ft2 F", "input", "Table 4A"),
        step("heating difference", heatingF, "F", "table", difference.reference),
        step("cooling difference", difference.cooling, "F", "table", difference.reference),
      ],
    };
  };
  const sunlitWall = (massGroup: MassGroup, color: keyof typeof WALL_COLOR) =>
    outside(
      opaque.wallDifference[massGroup].sunlit * WALL_COLOR[color],
      `Table 4B, ${massGroup}, ${color}`,
    );

  const slab = (own: Extract<HouseSurface, { kind: "slab" }>): Rate => {
    const slabHeatingF = heatingDifference + (own.radiantHeated ? RADIANT_FLOOR_F : 0);
    const { edgeInsulation: edge, underInsulation: under } = own;
    if (isBuried(own)) {
      const curve =
        opaque.basementSlabUValue[under.rValue >= INSULATED_BASEMENT_SLAB_R ? "insulated" : "bare"];
      const widest = Math.min(own.shortestWidthFeet, curve.at.at(-1)!);
      const uValue = interpolate(curve.at, curve.values, widest);
      return {
        heating: uValue * slabHeatingF,
        cooling: 0,
        trace: [
          step("U-value", uValue, "Btu/h ft2 F", "table", "Table 4A, 21"),
          step("heating difference", slabHeatingF, "F", "formula", "Table 4A, 21"),
        ],
      };
    }
    const ground =
      soil.texture === "heavy" && soil.moisture === "wet"
        ? "heavyWet"
        : soil.texture === "light" && soil.moisture === "dry"
          ? "lightDry"
          : "mixed";
    const factor = (place: keyof typeof opaque.slabEdgeFactor, rValue: number) => {
      const curve = opaque.slabEdgeFactor[place][ground];
      return interpolateWithin(curve.at, curve.values, rValue);
    };
    const hasEdge = edge.rValue > 0 && edge.depthFeet >= EDGE_INSULATION_FEET;
    const hasUnder = under.rValue > 0 && under.widthFeet >= UNDER_INSULATION_FEET;
    const edgeFactor = Math.min(
      factor("vertical", hasEdge ? edge.rValue : 0),
      factor("under", hasUnder ? under.rValue : 0),
      factor("both", hasUnder && edge.rValue > 0 ? Math.min(edge.rValue, under.rValue) : 0),
    );
    return {
      heating: edgeFactor * slabHeatingF,
      cooling: 0,
      trace: [
        step("edge heat loss", edgeFactor, "Btu/h ft F", "table", "Table 4A, 22"),
        step("heating difference", slabHeatingF, "F", "formula", "Table 4A, 22"),
      ],
    };
  };

  const surface = (own: HouseSurface): Rate => {
    switch (own.kind) {
      case "exterior-wall":
        return conducted(own.uValue, sunlitWall(own.massGroup, own.color));
      case "below-grade-wall":
        return conducted(
          own.aboveGradeUValue,
          own.aboveGradeBufferSpaceId === null
            ? sunlitWall(own.massGroup, own.color)
            : across(own.aboveGradeBufferSpaceId, { kind: "wall", massGroup: own.massGroup }),
        );
      case "partition-wall":
        return conducted(
          own.uValue,
          across(own.bufferSpaceId, { kind: "wall", massGroup: own.massGroup }),
        );
      case "partition-ceiling":
        return conducted(own.uValue, across(own.bufferSpaceId, { kind: "ceiling" }));
      case "partition-floor":
        return conducted(
          own.uValue,
          across(own.bufferSpaceId, {
            kind: "floor",
            uValue: own.uValue,
            radiantHeated: own.radiantHeated,
          }),
          own.radiantHeated,
        );
      case "floor-over-open-air":
        return conducted(
          own.uValue,
          outside(opaque.openFloorDifference, "Table 4A, 20"),
          own.radiantHeated,
        );
      case "roof-ceiling": {
        const finish = DECK_FINISH[roofLevel(own.roof)]!;
        const deck = own.construction === "deck-on-beams" ? "17" : "18";
        const curve =
          opaque[deck === "17" ? "deckOnBeamsDifference" : "deckOnJoistsDifference"][finish];
        const base = interpolateWithin(curve.at, curve.values, own.insulationRValue);
        return conducted(own.uValue, outside(base, `Table 4A, ${deck}, ${finish}`));
      }
      case "slab":
        return slab(own);
    }
  };

  const buriedWall = (own: Extract<HouseSurface, { kind: "below-grade-wall" }>): Rate => ({
    heating: own.belowGradeUValue * heatingDifference,
    cooling: 0,
    trace: [
      step("U-value with soil", own.belowGradeUValue, "Btu/h ft2 F", "input", "Table 4A, 15"),
      step("heating difference", heatingDifference, "F", "formula", "Worksheet A"),
    ],
  });

  const spaceBeyond = (host: HouseSurface) => {
    if ("bufferSpaceId" in host) return host.bufferSpaceId;
    return host.kind === "below-grade-wall" ? host.aboveGradeBufferSpaceId : null;
  };
  const door = (uValue: number, host: HouseSurface) => {
    const beyond = spaceBeyond(host);
    return conducted(
      uValue,
      beyond === null
        ? outside(opaque.doorDifference, "Table 4A, 11")
        : across(beyond, { kind: "door" }),
    );
  };
  const glassInPartition = (uValue: number, spaceId: string) =>
    conducted(uValue, across(spaceId, { kind: "glass" }));

  return { surface, buriedWall, door, glassInPartition, spaceBeyond };
}
