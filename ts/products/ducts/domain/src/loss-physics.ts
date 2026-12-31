const RHO = 0.075;
const DEFAULT_ROUGHNESS_FT = 0.0003;

/** @summary Duct cross-section area (ft2) and hydraulic diameter (in). @stability stable */
export interface Section {
  areaFt2: number;
  dhIn: number;
}

/** @summary Area (ft2) and hydraulic diameter (in) for a round duct. @finds round duct, equivalent round, circular section @example roundSection(20) @stability stable */
export const roundSection = (dIn: number): Section => ({
  areaFt2: (Math.PI / 4) * (dIn / 12) ** 2,
  dhIn: dIn,
});
/** @summary Area (ft2) and hydraulic diameter (in) for a rectangular duct. @finds rectangular duct, rect section, duct area, hydraulic diameter @example rectSection(24, 12) @stability stable */
export const rectSection = (wIn: number, hIn: number): Section => ({
  areaFt2: (wIn * hIn) / 144,
  dhIn: (2 * wIn * hIn) / (wIn + hIn),
});

const isPositive = (n: number | null | undefined): n is number =>
  typeof n === "number" && Number.isFinite(n) && n > 0;

/** @summary Section properties from shape ("round" | "rectangular") and inch dimensions, or null. @finds duct section, hydraulic diameter @example sectionOf("rectangular", null, 24, 12) @stability stable */
export function sectionOf(
  shape: string,
  diameterIn?: number | null,
  widthIn?: number | null,
  heightIn?: number | null,
): Section | null {
  if (shape === "round" && isPositive(diameterIn)) return roundSection(diameterIn);
  if (shape === "rectangular" && isPositive(widthIn) && isPositive(heightIn))
    return rectSection(widthIn, heightIn);
  return null;
}

/** @summary Standard-air Reynolds number (8.56*dh*fpm, fixed standard-air viscosity) from hydraulic diameter (in) and velocity (fpm). @finds reynolds number, duct airflow @example reynoldsNumber(16, 1200) @stability stable */
export const reynoldsNumber = (dhIn: number, velocityFpm: number) => 8.56 * dhIn * velocityFpm;

/** @summary Darcy friction factor via the Altshul-Tsal correlation for ASHRAE duct sizing. @finds friction factor, altshul tsal, darcy friction, roughness @example altshulTsalFriction(16, 0.0003, 120000) @stability stable */
export function altshulTsalFriction(dhIn: number, roughnessFt: number, reynolds: number): number {
  const f0 = reynolds > 0 ? 0.11 * ((12 * roughnessFt) / dhIn + 68 / reynolds) ** 0.25 : 0;
  return f0 >= 0.018 ? f0 : 0.85 * f0 + 0.0028;
}

/** @summary Air velocity pressure (in. wg) from velocity (fpm) and density (lb/ft3). @finds velocity pressure, dynamic pressure, velocity, fpm @example velocityPressure(1200, 0.075) @stability stable */
export const velocityPressure = (fpm: number, density = RHO) => density * (fpm / 1097) ** 2;

/** @summary Straight-duct Darcy-Weisbach pressure drop (in. wg) over length (ft). @finds darcy loss, pressure drop, static pressure, loss, straight duct @example darcyLoss(0.019, 35, 16, 0.09) @stability stable */
export const darcyLoss = (frictionFactor: number, lengthFt: number, dhIn: number, pvInWg: number) =>
  dhIn > 0 ? ((12 * frictionFactor * lengthFt) / dhIn) * pvInWg : 0;

/** @summary Straight-duct friction result: pressure drop dp (in. wg), velocity fpm, velocity pressure pv, factor f, Reynolds re. @stability stable */
export interface Friction {
  dp: number;
  fpm: number;
  pv: number;
  f: number;
  re: number;
}

/** @summary Straight-duct air pressure drop (in. wg), fpm, pv, f, Re. Fixed 0.075 lb/ft3 standard air; defaults to galvanized steel (0.0003 ft); straight duct only (no fittings). @finds duct pressure drop, pressure drop, friction, velocity, cfm, static pressure, duct loss, galvanized @example friction(rectSection(24, 12), 2400, 35, GALVANIZED_STEEL_ROUGHNESS) @stability stable */
export function friction(
  section: Section,
  cfm: number,
  lengthFt: number,
  roughnessFt = DEFAULT_ROUGHNESS_FT,
): Friction {
  const fpm = cfm / section.areaFt2;
  const pv = velocityPressure(fpm);
  if (!(fpm > 0)) return { dp: 0, fpm: 0, pv: 0, f: 0, re: 0 };
  const re = reynoldsNumber(section.dhIn, fpm);
  const f = altshulTsalFriction(section.dhIn, roughnessFt, re);
  return { dp: darcyLoss(f, lengthFt, section.dhIn, pv), fpm, pv, f, re };
}
