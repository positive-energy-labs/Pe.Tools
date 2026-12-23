import type { House, HouseSystem } from "@pe/loads-contract/house";

import type { Factors } from "./assemble.ts";
import { glassRates } from "./glass.ts";
import { cfmFromAirChanges, infiltrationCfm, leakageAreaSquareInches } from "./infiltration.ts";
import { interpolate, interpolateGrid, interpolateWithin } from "./interpolate.ts";
import { opaqueRates } from "./opaque.ts";
import type { GlassRate } from "./rate.ts";
import type { Tables } from "./tables.ts";

type Season = "heating" | "cooling";
type Tightness = keyof Tables["air"]["fireplaceCfm"];
type DuctTable = Tables["ducts"][string];

const TIGHTNESS = ["tight", "semi-tight", "average", "semi-loose", "loose"] as const;
const MORE_FIREPLACES_CFM = [0, 0, 7, 10] as const;
const TABLE_STORIES = [1, 2, 3];

const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

function averageTightnessCfm(tightness: readonly Tightness[], cfm: Tables["air"]["fireplaceCfm"]) {
  const level = sum(tightness.map((each) => TIGHTNESS.indexOf(each))) / tightness.length;
  return interpolate(
    TIGHTNESS.map((_, index) => index),
    TIGHTNESS.map((each) => cfm[each]),
    level,
  );
}

function infiltrationRates(house: House, { air }: Tables): Factors["infiltration"] {
  const { conditions, infiltration } = house;
  const { leakage, storiesAboveGrade, exposures } = infiltration;
  const { heating, cooling, elevationFeet } = conditions;
  const fireplaces = "fireplaces" in leakage ? leakage.fireplaces.map((f) => f.tightness) : [];
  const chimneys =
    fireplaces.length === 0
      ? 0
      : averageTightnessCfm(fireplaces, air.fireplaceCfm) +
        MORE_FIREPLACES_CFM[Math.min(3, fireplaces.length)]!;

  if (leakage.kind === "tightness" || leakage.kind === "known-air-changes") {
    const story = storiesAboveGrade === 1 ? "oneStory" : "twoStory";
    const table = air.airChanges[exposures === "one-or-two" ? "fewExposures" : story];
    const changesPerHour = (season: Season, floorArea: number) => {
      if (leakage.kind === "known-air-changes")
        return season === "heating" ? leakage.winterPerHour : leakage.summerPerHour;
      const column = air.floorAreaUpTo.findIndex((limit) => floorArea <= limit);
      return table[season][leakage.tightness].at(column)!;
    };
    const cfm = (season: Season, served: "heated" | "cooled") => {
      const rooms = house.rooms.filter((room) => room[served]);
      const changes = changesPerHour(season, sum(rooms.map((room) => room.floorAreaSquareFeet)));
      return cfmFromAirChanges(changes, sum(rooms.map((room) => room.volumeAboveGradeCubicFeet)));
    };
    return {
      heatingCfm: cfm("heating", "heated") + chimneys,
      coolingCfm: cfm("cooling", "cooled"),
    };
  }

  const area =
    leakage.kind === "leakage-area"
      ? leakage.at4PascalsSquareInches
      : leakageAreaSquareInches({
          cfm: leakage.testCfm,
          pascals: leakage.testPascals,
          exponent: leakage.exponent,
          elevationFeet,
        });
  const table =
    air.leakageArea[exposures === "one-or-two" ? "oneOrTwoExposures" : "threeOrFourExposures"];
  const { shieldingClass, winterWindMph, summerWindMph } = leakage;
  const windByStory = table.wind[shieldingClass - 1]!.map((value) => {
    if (value === null) throw new Error(`Table 5E has no shielding class ${shieldingClass}`);
    return value;
  });
  const coefficients = {
    stack: interpolate(TABLE_STORIES, table.stack, storiesAboveGrade),
    wind: interpolate(TABLE_STORIES, windByStory, storiesAboveGrade),
  };
  return {
    heatingCfm:
      infiltrationCfm(area, coefficients, heating.indoorF - heating.outdoorF, winterWindMph) +
      chimneys,
    coolingCfm: infiltrationCfm(
      area,
      coefficients,
      cooling.outdoorF - cooling.indoorF,
      summerWindMph,
    ),
  };
}

function ductAreaShares(
  { extent, leakage, table }: HouseSystem["ducts"][number],
  areas: DuctTable["areas"],
  floorArea: number,
) {
  if (extent.kind === "risers") {
    if (areas !== null) throw new Error(`Table ${table} is not for risers`);
    const size = extent.count * extent.stories;
    return { supplyAndReturn: size, return: size };
  }
  if (areas === null) throw new Error(`Table ${table} is for risers: give a count and stories`);
  if (extent.kind === "share") return { supplyAndReturn: extent.share, return: extent.share };
  const ofDefault = (own: number, usual: readonly number[]) => {
    const area = interpolate(areas.floorAreas, usual, floorArea);
    return area === 0 ? 0 : own / area;
  };
  const supply = ofDefault(extent.supplySquareFeet, areas.supply);
  const back = ofDefault(extent.returnSquareFeet, areas.return);
  return {
    supplyAndReturn: areas.supplyShare[leakage] * supply + areas.returnShare[leakage] * back,
    return: back,
  };
}

function ductRates({ conditions }: House, { ducts }: Tables, system: HouseSystem) {
  const groups = system.ducts.map((group) => {
    const table = ducts[group.table];
    if (!table)
      throw new Error(`No duct table ${group.table}. There are: ${Object.keys(ducts).join(", ")}`);
    const smallest = table.heating.base.columns[0]!;
    const heatedArea = Math.max(smallest, group.lookupFloorAreaSquareFeet.heating);
    const cooledArea = Math.max(smallest, group.lookupFloorAreaSquareFeet.cooling);
    const factor = (part: "heating" | "sensible", outdoorF: number, floorArea: number) => {
      const { base, insulation, leakage } = table[part];
      const { rows, columns, values } = base;
      return (
        interpolateGrid(rows, columns, values, outdoorF, floorArea) *
        interpolateWithin(insulation.at, insulation.values, group.insulationRValue) *
        interpolateWithin(insulation.at, leakage[group.leakage], group.insulationRValue) *
        ductAreaShares(group, table.areas, floorArea).supplyAndReturn
      );
    };
    const { rows, columns, values } = table.latent.base;
    const grains = conditions.cooling.grainsDifference;
    const latentBase = interpolateGrid(
      [0, ...rows],
      columns,
      [columns.map(() => 0), ...values],
      grains,
      cooledArea,
    );
    const latentBtuh =
      latentBase *
      table.latent.leakage[group.leakage] *
      ductAreaShares(group, table.areas, cooledArea).return;
    const carriesHeat = group.serves !== "cooling";
    const carriesCooling = group.serves !== "heating";
    return {
      heating: carriesHeat ? factor("heating", conditions.heating.outdoorF, heatedArea) : 0,
      sensible: carriesCooling ? factor("sensible", conditions.cooling.outdoorF, cooledArea) : 0,
      latentBtuh: carriesCooling ? latentBtuh : 0,
    };
  });
  return {
    heating: sum(groups.map(({ heating }) => heating)),
    sensible: sum(groups.map(({ sensible }) => sensible)),
    latentBtuh: sum(groups.map(({ latentBtuh }) => latentBtuh)),
  };
}

export function rateHouse(house: House, tables: Tables): Factors {
  const glass = glassRates(house, tables);
  const opaque = opaqueRates(house, tables);
  const hosts = new Map(house.surfaces.map((surface) => [surface.id, surface]));

  const opening = (own: House["openings"][number]): GlassRate => {
    if (own.kind === "skylight") return glass.skylight(own);
    const host = hosts.get(own.surfaceId);
    if (!host) throw new Error(`No surface ${own.surfaceId} for ${own.id}`);
    if (own.kind === "door") return { ...opaque.door(own.uValue, host), hourlyCooling: [] };
    const beyond = opaque.spaceBeyond(host);
    if (beyond !== null) {
      const rate = opaque.glassInPartition(own.uValue, beyond);
      const hours = tables.glass.hourlyTemperatureShift[house.conditions.cooling.dailyRange];
      return { ...rate, hourlyCooling: hours.map(() => rate.cooling) };
    }
    if (!("azimuthDegrees" in host))
      throw new Error(`${own.id} is in ${host.id}, which faces no direction`);
    return glass.window(own, host.azimuthDegrees);
  };

  return {
    surfaces: new Map(house.surfaces.map((surface) => [surface.id, opaque.surface(surface)])),
    buriedWalls: new Map(
      house.surfaces.flatMap((surface) =>
        surface.kind === "below-grade-wall" ? [[surface.id, opaque.buriedWall(surface)]] : [],
      ),
    ),
    openings: new Map(house.openings.map((own) => [own.id, opening(own)])),
    infiltration: infiltrationRates(house, tables),
    ducts: new Map(house.systems.map((system) => [system.id, ductRates(house, tables, system)])),
  };
}
