import { describe, expect, test } from "vite-plus/test";
import { ductInputError, materials, solve } from "./duct-loss-math.ts";
import {
  altshulTsalFriction,
  darcyLoss,
  friction,
  rectSection,
  reynoldsNumber,
  roundSection,
  sectionOf,
  velocityPressure,
} from "./loss-physics.ts";

describe("shared Altshul-Tsal friction physics", () => {
  test("matches hand-computed ASHRAE/Darcy values for round and rectangular ducts", () => {
    const roughness = materials["galvanized steel"];

    const round = solve({
      shape: "round",
      a: 12,
      b: 12,
      cfm: 1000,
      length: 50,
      roughness,
      density: 0.075,
    });
    expect(round.velocity).toBeCloseTo(1273.2395, 3);
    expect(round.reynolds).toBeCloseTo(130787.17, 1);
    expect(round.friction).toBeCloseTo(0.018614, 6);
    expect(round.loss).toBeCloseTo(0.094032, 6);

    const roundPhys = friction(roundSection(12), 1000, 50, roughness);
    expect(roundPhys.fpm).toBeCloseTo(1273.2395, 3);
    expect(roundPhys.re).toBeCloseTo(130787.17, 1);
    expect(roundPhys.f).toBeCloseTo(0.018614, 6);
    expect(roundPhys.pv).toBeCloseTo(0.101034, 6);
    expect(roundPhys.dp).toBeCloseTo(0.094032, 6);

    const rect = solve({
      shape: "rect",
      a: 18,
      b: 12,
      cfm: 1500,
      length: 100,
      roughness,
      density: 0.075,
    });
    expect(rect.velocity).toBeCloseTo(1000, 6);
    expect(rect.reynolds).toBeCloseTo(123264, 3);
    expect(rect.friction).toBeCloseTo(0.018509, 6);
    expect(rect.loss).toBeCloseTo(0.09613, 6);
    expect(rect.lossPer100).toBeCloseTo(0.09613, 6);

    const rectPhys = friction(rectSection(18, 12), 1500, 100, roughness);
    expect(rectPhys.fpm).toBeCloseTo(1000, 6);
    expect(rectPhys.re).toBeCloseTo(123264, 3);
    expect(rectPhys.f).toBeCloseTo(0.018509, 6);
    expect(rectPhys.pv).toBeCloseTo(0.062323, 6);
    expect(rectPhys.dp).toBeCloseTo(0.09613, 6);
  });

  test("honors non-default air density in velocity pressure and duct loss (altitude 0.062 lb/ft³)", () => {
    const altitude = solve({
      shape: "rect",
      a: 18,
      b: 12,
      cfm: 1500,
      length: 100,
      roughness: materials["galvanized steel"],
      density: 0.062,
    });
    expect(velocityPressure(1000, 0.062)).toBeCloseTo(0.05152, 6);
    expect(altitude.loss).toBeCloseTo(0.079467, 6);
    expect(altitude.lossPer100).toBeCloseTo(0.079467, 6);
  });

  test("altshulTsalFriction applies the 0.85f' + 0.0028 branch below 0.018", () => {
    const re = reynoldsNumber(24, 3000);
    expect(re).toBe(616320);
    const f = altshulTsalFriction(24, 0.0001, re);
    expect(f).toBeCloseTo(0.013321, 6);
    expect(darcyLoss(f, 100, 24, velocityPressure(3000))).toBeCloseTo(0.373599, 5);
  });

  test("preserves edge-case behavior: loss-physics returns zeros on nonpositive flow; duct-loss-math keeps 0.0028 at zero flow", () => {
    expect(friction(roundSection(12), 0, 50)).toEqual({ dp: 0, fpm: 0, pv: 0, f: 0, re: 0 });
    expect(friction(roundSection(12), -100, 50)).toEqual({ dp: 0, fpm: 0, pv: 0, f: 0, re: 0 });

    const zeroFlow = solve({
      shape: "round",
      a: 12,
      b: 12,
      cfm: 0,
      length: 50,
      roughness: 0.0003,
      density: 0.075,
    });
    expect(zeroFlow.velocity).toBe(0);
    expect(zeroFlow.reynolds).toBe(0);
    expect(zeroFlow.friction).toBe(0.0028);
    expect(zeroFlow.loss).toBe(0);
    expect(zeroFlow.lossPer100).toBe(0);

    expect(
      ductInputError({
        shape: "rect",
        a: 12,
        b: 0,
        cfm: 500,
        length: 10,
        roughness: 0.0003,
        density: 0.075,
      }),
    ).toBe("Duct dimensions must be greater than zero");
  });

  test("sectionOf rejects zero, negative, and non-finite dimensions", () => {
    expect(sectionOf("round", -12)).toBeNull();
    expect(sectionOf("round", 0)).toBeNull();
    expect(sectionOf("round", Number.NaN)).toBeNull();
    expect(sectionOf("rectangular", null, -18, 12)).toBeNull();
    expect(sectionOf("rectangular", null, 18, -12)).toBeNull();
    expect(sectionOf("rectangular", null, 18, 0)).toBeNull();
    expect(sectionOf("round", 12)?.dhIn).toBe(12);
    expect(sectionOf("rectangular", null, 18, 12)?.dhIn).toBeCloseTo(14.4, 10);
  });
});
