const RHO = 0.075;
const DEFAULT_ROUGHNESS_FT = 0.0003;

export interface Section {
  areaFt2: number;
  dhIn: number;
}

export const roundSection = (dIn: number): Section => ({
  areaFt2: (Math.PI / 4) * (dIn / 12) ** 2,
  dhIn: dIn,
});
export const rectSection = (wIn: number, hIn: number): Section => ({
  areaFt2: (wIn * hIn) / 144,
  dhIn: (2 * wIn * hIn) / (wIn + hIn),
});

const isPositive = (n: number | null | undefined): n is number =>
  typeof n === "number" && Number.isFinite(n) && n > 0;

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

export const reynoldsNumber = (dhIn: number, velocityFpm: number) => 8.56 * dhIn * velocityFpm;

export function altshulTsalFriction(dhIn: number, roughnessFt: number, reynolds: number): number {
  const f0 = reynolds > 0 ? 0.11 * ((12 * roughnessFt) / dhIn + 68 / reynolds) ** 0.25 : 0;
  return f0 >= 0.018 ? f0 : 0.85 * f0 + 0.0028;
}

export const velocityPressure = (fpm: number, density = RHO) => density * (fpm / 1097) ** 2;

export const darcyLoss = (frictionFactor: number, lengthFt: number, dhIn: number, pvInWg: number) =>
  dhIn > 0 ? ((12 * frictionFactor * lengthFt) / dhIn) * pvInWg : 0;

export interface Friction {
  dp: number;
  fpm: number;
  pv: number;
  f: number;
  re: number;
}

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
