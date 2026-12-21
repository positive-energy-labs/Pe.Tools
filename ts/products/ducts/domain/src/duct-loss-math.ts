import {
  altshulTsalFriction,
  darcyLoss,
  rectSection,
  reynoldsNumber,
  roundSection,
  velocityPressure,
} from "./loss-physics.ts";

/**
 * Imperial duct friction loss — ASHRAE Fundamentals, Duct Design (Darcy with the Altshul-Tsal
 * friction factor). Units: cfm, ft, in, fpm, lbm/ft³, in. wg.
 */
export type DuctInput = {
  shape: "round" | "rect";
  /** Round: diameter (in). Rect: width (in). */
  a: number;
  /** Rect only: height (in). */
  b: number;
  cfm: number;
  /** Duct length (ft). */
  length: number;
  /** Absolute roughness ε (ft). */
  roughness: number;
  /** Air density (lbm/ft³); 0.075 is standard air. */
  density: number;
};

/** Galvanized steel absolute roughness in feet. */
export const GALVANIZED_STEEL_ROUGHNESS = 0.0003;

/** ASHRAE absolute roughness, ft. */
export const materials = {
  "galvanized steel": GALVANIZED_STEEL_ROUGHNESS,
  "aluminum / PVC / stainless": 0.0001,
  "fibrous glass duct (lined)": 0.003,
  "flexible duct, fully extended": 0.003,
  "flexible duct, 30% compressed": 0.01,
} as const;

export type DuctResult = {
  area: number; // ft²
  velocity: number; // fpm
  hydraulicDiameter: number; // in — D_h = 4A/P, drives f
  equivalentDiameter: number; // in — Huebscher: the round duct with the same loss at the same cfm
  reynolds: number;
  friction: number; // Darcy f
  lossPer100: number; // in. wg / 100 ft
  loss: number; // in. wg over `length`
};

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
