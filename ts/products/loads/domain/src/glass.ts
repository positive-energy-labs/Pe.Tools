import type { House } from "@pe/loads-contract/house";

import { interpolate } from "./interpolate.ts";
import { type GlassRate, step } from "./rate.ts";
import type { Tables } from "./tables.ts";

type Opening = House["openings"][number];
type Window = Extract<Opening, { kind: "window" }>;
type Skylight = Extract<Opening, { kind: "skylight" }>;
type Facing = keyof Tables["glass"]["facings"];

const FACINGS = [
  "north",
  "northeast",
  "east",
  "southeast",
  "south",
  "southwest",
  "west",
  "northwest",
] as const;
const TABLE_GLASS_SHGC = 0.87;
const OPEN_SLATS = 1.175;
const DOME_SURFACE = 1.25;
const WARM_AIR_AT_ROOF_F = 15;
const STYLE_FACTOR = {
  standard: { heating: 1, cooling: 1 },
  bay: { heating: 1.15, cooling: 1.15 },
  garden: { heating: 2.75, cooling: 2 },
  "french-door": { heating: 1, cooling: 0.7 },
} as const;
const INSECT_SCREEN_CUT = { inside: 0.1, outside: 0.2 } as const;

const facingOf = (azimuthDegrees: number): Facing => FACINGS[Math.round(azimuthDegrees / 45) % 8]!;

function shadeFactor(glass: Window | Skylight, shades: Tables["glass"]["shades"]) {
  const shade = glass.internalShade;
  if (shade === null) return 1;
  const distance = (row: (typeof shades)[number]) =>
    Math.abs(row.solarHeatGainCoefficient - glass.solarHeatGainCoefficient);
  const row = shades
    .filter(({ panes }) => panes === glass.panes)
    .reduce((best, other) => (distance(other) < distance(best) ? other : best));
  if (shade.type === "blinds")
    return row.blinds[shade.color] * (shade.slats === "45-degrees" ? OPEN_SLATS : 1);
  const drawn =
    shade.type === "drapes" ? row.drapes[shade.openness] : row.rollerShade[shade.fabric];
  return shade.coverage * drawn + (1 - shade.coverage);
}

export function glassRates({ conditions }: House, { glass }: Tables) {
  const { latitudeDegrees, heating, cooling } = conditions;
  const heatingDifference = heating.indoorF - heating.outdoorF;
  const coolingDifference = cooling.outdoorF - cooling.indoorF;
  const hours = glass.hourlyTemperatureShift[cooling.dailyRange].map((shift, hour) => ({
    hour,
    difference: coolingDifference + shift,
  }));
  const average = { hour: null, difference: coolingDifference };
  type Moment = { readonly hour: number | null; readonly difference: number };

  const peakSun = (peak: readonly number[]) =>
    interpolate(glass.sunLatitudes, peak, latitudeDegrees);
  const sun = (from: Tables["glass"]["horizontal"], moment: Moment, shaded: boolean) => {
    const column = shaded ? "shaded" : "bare";
    const share =
      moment.hour === null ? from.averageLoad[column] : from.hourlyLoad[column][moment.hour]!;
    return peakSun(from.peakSun) * share;
  };
  const shadeLine = (facing: Facing, { hour }: Moment) => {
    const own = glass.facings[facing];
    return hour === null
      ? interpolate(glass.averageShadeLineLatitudes, own.averageShadeLine, latitudeDegrees)
      : interpolate(
          glass.hourlyShadeLineLatitudes,
          own.hourlyShadeLine.map((latitude) => latitude[hour]!),
          latitudeDegrees,
        );
  };

  const rate = (
    heatingRate: number,
    coolingAt: (moment: Moment) => number,
    trace: GlassRate["trace"],
  ) => ({
    heating: heatingRate,
    cooling: coolingAt(average),
    hourlyCooling: hours.map(coolingAt),
    trace,
  });

  const window = (own: Window, azimuthDegrees: number): GlassRate => {
    const facing = facingOf(azimuthDegrees);
    const shade = shadeFactor(own, glass.shades);
    const style = STYLE_FACTOR[own.ratedAsUnit ? "standard" : own.style];
    const { screen, overhang } = own;
    const insects =
      screen?.kind === "insect" ? 1 - INSECT_SCREEN_CUT[screen.side] * screen.coverage : 1;
    const sunScreen = screen?.kind === "sun" ? screen.shadingCoefficient : 1;
    const solar = (own.solarHeatGainCoefficient / TABLE_GLASS_SHGC) * shade;
    const shadedShare = (moment: Moment) => {
      if (overhang === null) return 0;
      const top = overhang.aboveGlassTopFeet;
      const drop = shadeLine(facing, moment) * overhang.depthFeet - top;
      return Math.min(1, Math.max(0, drop / (overhang.aboveGlassBottomFeet - top)));
    };
    const coolingAt = (moment: Moment) => {
      const toward = (direction: Facing) =>
        (sun(glass.facings[direction], moment, own.internalShade !== null) * solar +
          own.uValue * moment.difference) *
        style.cooling *
        insects;
      const north = toward("north");
      return north + (toward(facing) - north) * sunScreen * (1 - shadedShare(moment));
    };
    return rate(own.uValue * heatingDifference * style.heating, coolingAt, [
      step("U-value", own.uValue, "Btu/h ft2 F", "input", "Table 2A or rating"),
      step("heating difference", heatingDifference, "F", "formula", "Worksheet A"),
      step("cooling difference", coolingDifference, "F", "formula", "Worksheet A"),
      step(
        `peak sun, ${facing}`,
        peakSun(glass.facings[facing].peakSun),
        "Btu/h ft2",
        "table",
        "Table 3D-2",
      ),
      step("inside shade", shade, "ratio", "table", "Table 3D-4"),
      step("window style, cooling", style.cooling, "ratio", "formula", "Table 3D-1"),
      step("insect screen", insects, "ratio", "formula", "Table 3D-1"),
      step("sun screen", sunScreen, "ratio", "input", "Table 3D-1"),
      step("share shaded by overhang", shadedShare(average), "ratio", "table", "Table 3E-1"),
    ]);
  };

  const skylight = (own: Skylight): GlassRate => {
    const facing = facingOf(own.azimuthDegrees);
    const shade = shadeFactor(own, glass.shades);
    const tilt = (own.tiltDegrees * Math.PI) / 180;
    const side = (part: Skylight["curb"]) =>
      part === null ? 0 : (part.uValue * part.areaSquareFeet) / own.areaSquareFeet;
    const uValue = own.uValue * (own.domed ? DOME_SURFACE : 1) + side(own.curb) + side(own.shaft);
    const shaded = own.internalShade !== null;
    const coolingAt = (moment: Moment) =>
      ((Math.cos(tilt) * sun(glass.horizontal, moment, shaded) +
        Math.sin(tilt) * sun(glass.facings[facing], moment, shaded)) *
        own.solarHeatGainCoefficient *
        shade) /
        TABLE_GLASS_SHGC +
      uValue * (moment.difference + WARM_AIR_AT_ROOF_F);
    return rate(uValue * heatingDifference, coolingAt, [
      step("U-value with curb and shaft", uValue, "Btu/h ft2 F", "formula", "Worksheet C"),
      step("heating difference", heatingDifference, "F", "formula", "Worksheet A"),
      step(
        "cooling difference at the roof",
        coolingDifference + WARM_AIR_AT_ROOF_F,
        "F",
        "formula",
        "Table 3D-1",
      ),
      step(
        "peak sun, level",
        peakSun(glass.horizontal.peakSun),
        "Btu/h ft2",
        "table",
        "Table 3D-2",
      ),
      step(
        `peak sun, ${facing}`,
        peakSun(glass.facings[facing].peakSun),
        "Btu/h ft2",
        "table",
        "Table 3D-2",
      ),
      step("inside shade", shade, "ratio", "table", "Table 3D-4"),
    ]);
  };

  return { window, skylight };
}
