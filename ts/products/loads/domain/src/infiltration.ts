import { altitudeFactor } from "./air.ts";

const SEA_LEVEL_AIR_DENSITY = 0.075;

export const cfmFromAirChanges = (airChangesPerHour: number, cubicFeet: number) =>
  (airChangesPerHour * cubicFeet) / 60;

export function leakageAreaSquareInches(test: {
  cfm: number;
  pascals: number;
  exponent: number;
  elevationFeet: number;
}) {
  const coefficient = test.cfm / test.pascals ** test.exponent;
  const density = SEA_LEVEL_AIR_DENSITY * altitudeFactor(test.elevationFeet);
  return 2.929 * coefficient * 4 ** (test.exponent - 0.5) * Math.sqrt(density / 2);
}

export const infiltrationCfm = (
  leakageArea: number,
  coefficients: { stack: number; wind: number },
  differenceF: number,
  windMph: number,
) =>
  leakageArea *
  Math.sqrt(coefficients.stack * Math.max(0, differenceF) + coefficients.wind * windMph ** 2);

export function pressureAdjustedCfm(cfm: number, exhaustCfm: number, supplyCfm: number) {
  const imbalance = exhaustCfm - supplyCfm;
  if (imbalance === 0) return cfm;
  const combined = cfm ** 1.5 + Math.sign(imbalance) * Math.abs(imbalance) ** 1.5;
  return Math.max(0, combined) ** 0.67;
}
