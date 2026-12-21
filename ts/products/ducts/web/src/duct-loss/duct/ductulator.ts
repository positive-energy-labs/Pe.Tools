export const EXP = { cfm: 1.9, diameter: 5.02, velocityDiameter: 2 } as const;
export const C = 0.109136;

export type Range = readonly [number, number];
export type Face = {
  K: number;
  origin: { frictionPair: number; velocityPair: number };
  range: {
    friction: Range;
    cfmFriction: Range;
    cfmVelocity: Range;
    velocity: Range;
    diameter: Range;
  };
};

export const FACES = {
  commercial: {
    K: 50,
    origin: { frictionPair: -250, velocityPair: -400 },
    range: {
      friction: [0.01, 10],
      cfmFriction: [30, 100_000],
      cfmVelocity: [60, 40_000],
      velocity: [200, 8000],
      diameter: [3, 60],
    },
  },
  residential: {
    K: 90,
    origin: { frictionPair: -208.6, velocityPair: -43.6 },
    range: {
      friction: [0.01, 1],
      cfmFriction: [20, 2000],
      cfmVelocity: [40, 1500],
      velocity: [200, 2000],
      diameter: [4, 20],
    },
  },
} as const satisfies Record<string, Face>;
export type FaceKey = keyof typeof FACES;

export const WINDOW = 180;

const log = Math.log10;

export function geometry(f: Face) {
  const pitch = {
    friction: f.K,
    cfmFriction: EXP.cfm * f.K,
    velocity: (EXP.diameter * f.K) / EXP.velocityDiameter,
    cfmVelocity: (EXP.diameter * f.K) / EXP.velocityDiameter,
    diameter: EXP.diameter * f.K,
  };
  return {
    pitch,
    spinOf: (D: number) => -pitch.diameter * log(D),
    diameterOf: (spin: number) => 10 ** (-spin / pitch.diameter),
    base: {
      friction: (dp: number) => f.origin.frictionPair + f.K * (log(dp) - log(C)),
      velocity: (V: number) =>
        f.origin.velocityPair + pitch.velocity * (log(V) - log(576 / Math.PI)),
    },
    disk: {
      cfmFriction: (Q: number) => f.origin.frictionPair + pitch.cfmFriction * log(Q),
      cfmVelocity: (Q: number) => f.origin.velocityPair + pitch.cfmVelocity * log(Q),
      diameter: (D: number) => WINDOW + pitch.diameter * log(D),
    },
    cfmAtFriction: (diskAngle: number) =>
      10 ** ((diskAngle - f.origin.frictionPair) / pitch.cfmFriction),
  };
}

export const read = (Q: number, D: number) => ({
  friction: (C * Q ** EXP.cfm) / D ** EXP.diameter,
  velocity: (576 * Q) / (Math.PI * D * D),
});
export const diameterFor = (Q: number, friction: number) =>
  ((C * Q ** EXP.cfm) / friction) ** (1 / EXP.diameter);

const equivalent = (a: number, b: number) => (1.3 * (a * b) ** 0.625) / (a + b) ** 0.25;

export function rectSides(D: number, sides = [4, 6, 8, 10, 12, 14, 16, 18, 20, 24, 30, 36]) {
  return sides.flatMap((a) => {
    let lo = a;
    let hi = 240;
    if (equivalent(a, lo) > D || equivalent(a, hi) < D) return [];
    for (let i = 0; i < 40; i++) {
      const mid = (lo + hi) / 2;
      if (equivalent(a, mid) < D) lo = mid;
      else hi = mid;
    }
    return [{ a, b: (lo + hi) / 2 }];
  });
}

export function ticks([min, max]: Range, labelled = [1, 2, 3, 4, 5, 6, 8]) {
  const out: { v: number; major: boolean; label?: string }[] = [];
  for (let dec = Math.floor(log(min)); dec <= Math.ceil(log(max)); dec++) {
    const unit = 10 ** dec;
    for (let m = 10; m < 100; m += m < 20 ? 1 : m < 50 ? 2 : 5) {
      const v = (m / 10) * unit;
      if (v < min * 0.999 || v > max * 1.001) continue;
      const major = m % 10 === 0;
      out.push({ v, major, label: major && labelled.includes(m / 10) ? short(v) : undefined });
    }
  }
  return out;
}

const short = (v: number) =>
  v >= 1000 ? `${v / 1000}k` : v < 1 ? v.toFixed(2).replace(/0$/, "") : String(v);

export const clamp = (v: number, [lo, hi]: Range) => Math.min(hi, Math.max(lo, v));

export const wrap = (deg: number) => ((((deg + 180) % 360) + 360) % 360) - 180;
