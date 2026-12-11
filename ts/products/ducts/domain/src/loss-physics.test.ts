import { describe, expect, test } from "vite-plus/test";
import { ductInputError, materials, solve } from "./duct-loss-math.ts";
import {
  altshulTsalFriction,
  darcyLoss,
  friction,
  rectSection,
  reynoldsNumber,
  roundSection,
  velocityPressure,
} from "./loss-physics.ts";

describe("shared Altshul-Tsal friction physics", () => {
  test("loss-physics friction() and duct-loss-math solve() agree on round and rectangular ducts", () => {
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
    const roundPhys = friction(roundSection(12), 1000, 50, roughness);
    expect(round.velocity).toBeCloseTo(roundPhys.fpm, 10);
    expect(round.reynolds).toBeCloseTo(roundPhys.re, 10);
    expect(round.friction).toBeCloseTo(roundPhys.f, 10);
    expect(round.loss).toBeCloseTo(roundPhys.dp, 10);

    const rect = solve({
      shape: "rect",
      a: 18,
      b: 12,
      cfm: 1500,
      length: 100,
      roughness,
      density: 0.075,
    });
    const rectPhys = friction(rectSection(18, 12), 1500, 100, roughness);
    expect(rect.velocity).toBeCloseTo(rectPhys.fpm, 10);
    expect(rect.reynolds).toBeCloseTo(rectPhys.re, 10);
    expect(rect.friction).toBeCloseTo(rectPhys.f, 10);
    expect(rect.loss).toBeCloseTo(rectPhys.dp, 10);
    expect(rect.lossPer100).toBeCloseTo(rectPhys.dp, 10);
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

  test("altshulTsalFriction applies the 0.85f' + 0.0028 branch below 0.018", () => {
    const re = reynoldsNumber(24, 3000);
    const f = altshulTsalFriction(24, 0.0001, re);
    const f0 = 0.11 * ((12 * 0.0001) / 24 + 68 / re) ** 0.25;
    expect(f0).toBeLessThan(0.018);
    expect(f).toBeCloseTo(0.85 * f0 + 0.0028, 12);
    expect(darcyLoss(f, 100, 24, velocityPressure(3000))).toBeGreaterThan(0);
  });
});
