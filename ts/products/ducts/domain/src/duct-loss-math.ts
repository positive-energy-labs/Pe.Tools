import {
  altshulTsalFriction,
  darcyLoss,
  rectSection,
  reynoldsNumber,
  roundSection,
  velocityPressure,
} from "./loss-physics.ts";

/** @summary Straight-duct loss solver inputs: shape, inch dimensions, cfm, length (ft), roughness (ft), air density (lb/ft3). @stability stable */
export type DuctInput = {
  shape: "round" | "rect";
  a: number;
  b: number;
  cfm: number;
  length: number;
  roughness: number;
  density: number;
};

/** @summary Default absolute roughness (0.0003 ft) for galvanized steel sheet-metal duct. @finds galvanized, galvanized steel, duct roughness @stability stable */
export const GALVANIZED_STEEL_ROUGHNESS = 0.0003;

/** @summary Standard ASHRAE duct material roughness table (ft) for galvanized sheet metal, aluminum/PVC, lined, and flex duct. @finds duct materials, galvanized, roughness @stability stable */
export const materials = {
  "galvanized steel": GALVANIZED_STEEL_ROUGHNESS,
  "aluminum / PVC / stainless": 0.0001,
  "fibrous glass duct (lined)": 0.003,
  "flexible duct, fully extended": 0.003,
  "flexible duct, 30% compressed": 0.01,
} as const;

/** @summary Straight-duct solver output: area (ft2), velocity (fpm), hydraulic/equivalent diameter (in), Reynolds, friction, lossPer100 and loss (in. wg). @stability stable */
export type DuctResult = {
  area: number;
  velocity: number;
  hydraulicDiameter: number;
  equivalentDiameter: number;
  reynolds: number;
  friction: number;
  lossPer100: number;
  loss: number;
};

/** @summary Validates straight-duct inputs and returns an error message or null when valid. @finds validate duct input, duct error @stability stable */
export function ductInputError(d: DuctInput): string | null {
  if (![d.a, d.b, d.cfm, d.length, d.roughness, d.density].every(Number.isFinite))
    return "Enter finite duct dimensions, airflow and material values";
  if (d.a <= 0 || (d.shape === "rect" && d.b <= 0))
    return "Duct dimensions must be greater than zero";
  if (d.cfm < 0) return "Airflow must be zero or greater";
  if (d.length < 0 || d.roughness < 0 || d.density <= 0)
    return "Length and roughness must be zero or greater; density must be greater than zero";
  return null;
}

/** @summary Straight-duct air solver (area, fpm, eq. dia, f, lossPer100, loss in. wg) for given roughness/density. Standard-air viscosity in Re; straight duct only (no fittings). @finds duct pressure drop, pressure drop, friction, velocity, cfm, equivalent round, static pressure, duct loss, galvanized, rectangular duct, round duct, ductulator @example solve({ shape: "rect", a: 24, b: 12, cfm: 2400, length: 35, roughness: GALVANIZED_STEEL_ROUGHNESS, density: 0.075 }) @stability stable */
export function solve(d: DuctInput): DuctResult {
  const error = ductInputError(d);
  if (error) throw Error(error);
  const [a, b] = d.shape === "round" ? [d.a, d.a] : [d.a, d.b];
  const { areaFt2: area, dhIn: hydraulicDiameter } =
    d.shape === "round" ? roundSection(a) : rectSection(a, b);
  const equivalentDiameter = d.shape === "round" ? a : (1.3 * (a * b) ** 0.625) / (a + b) ** 0.25;
  const velocity = area > 0 ? d.cfm / area : 0;
  const reynolds = reynoldsNumber(hydraulicDiameter, velocity);
  const friction = altshulTsalFriction(hydraulicDiameter, d.roughness, reynolds);
  const pv = velocityPressure(velocity, d.density);
  return {
    area,
    velocity,
    hydraulicDiameter,
    equivalentDiameter,
    reynolds,
    friction,
    lossPer100: darcyLoss(friction, 100, hydraulicDiameter, pv),
    loss: darcyLoss(friction, d.length, hydraulicDiameter, pv),
  };
}
