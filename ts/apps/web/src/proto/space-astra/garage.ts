import { Box3, Triangle, Vector3 } from "three";

export type Point = [number, number, number];
export type Solid = { name: string; lo: Point; hi: Point };
export const box = (
  name: string,
  x: number,
  y: number,
  z: number,
  X: number,
  Y: number,
  Z: number,
): Solid => ({ name, lo: [x, y, z], hi: [X, Y, Z] });
export const beam = "W16×40 · IFC #88412";
export const tray = "Cable tray · CT-4";
export const joist = "Ceiling joist · J-12";
export const keep = "Service keep-out";
export const from: Point = [3, 7, 10.2];
export const to: Point = [29, 10.2, 10.2];
export const options = [
  { name: "Balanced", via: [16, 8.6, 10.2], note: "Level crossing" },
  { name: "High", via: [16, 8.6, 11.5], note: "Above tray" },
  { name: "Low", via: [16, 8.6, 8.1], note: "Below steel" },
  { name: "Alternate", via: [16, 3.65, 10.2], note: "East wall" },
] satisfies { name: string; via: Point; note: string }[];
export function obstacles(moved = false, reserve?: Point) {
  const volumes = [
    box(beam, 8.4, 5.5, 8.79, 9.3, 16, 9.28),
    box(joist, 21.5, 6, 12.28, 22.2, 16, 13.4),
    box(tray, 11, moved ? 6 : 9.6, 9.8, 13.5, 16, 10.7),
    box("Supply riser · S2", 18.4, 0, 0, 20, 1.8, 13.6),
    box("Exhaust main · EX-7", 4, 13.5, 9.35, 30, 15.2, 10.9),
    box("Pump skid · P-2", 11, 1, 0, 15, 4, 5.7),
  ];
  if (reserve) {
    const [x, y, z] = reserve;
    volumes.push(box(keep, x - 1.5, y - 1.5, z - 2, x + 1.5, y + 1.5, z + 2));
  }
  return volumes;
}
export function line(
  index: number,
  a: Point = from,
  b: Point = to,
  via?: Point,
  dogleg = !!via,
): Point[] {
  const [x, y, z] = via ?? options[index].via;
  const [ax, ay, az] = a,
    [bx, by, bz] = b;
  const points: Point[] =
    index === 3
      ? [
          a,
          [ax, y, az],
          [ax, y, z],
          [x, y, z],
          [Math.max(x, bx - 4), y, z],
          [Math.max(x, bx - 4), by, z],
          [Math.max(x, bx - 4), by, bz],
          b,
        ]
      : [
          a,
          [ax, ay, z],
          [x, ay, z],
          [x, y, z],
          [dogleg ? Math.min(x + 3, bx) : x, y, z],
          [dogleg ? Math.min(x + 3, bx) : x, by, z],
          [bx, by, z],
          b,
        ];
  // Remove redundant vertices so station lengths and bend counts describe the drawn path.
  const path: Point[] = [];
  for (const point of points) {
    const last = path.at(-1),
      prev = path.at(-2);
    if (last && point.every((v, i) => v === last[i])) continue;
    if (last && prev && point.some((v, i) => (v - last[i]) * (last[i] - prev[i]) > 0)) path.pop();
    path.push(point);
  }
  return path;
}
export const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));
export function corners({ lo, hi }: Solid): Point[] {
  return Array.from({ length: 8 }, (_, i) => [
    i & 1 ? hi[0] : lo[0],
    i & 2 ? hi[1] : lo[1],
    i & 4 ? hi[2] : lo[2],
  ]);
}
export const faces = [
  [0, 2, 6, 4],
  [1, 3, 7, 5],
  [0, 1, 5, 4],
  [2, 3, 7, 6],
  [0, 1, 3, 2],
  [4, 5, 7, 6],
];
export function triangles(s: Solid) {
  const c = corners(s).map((p) => new Vector3(...p));
  return faces.flatMap(([a, b, d, e]) => [
    new Triangle(c[a], c[b], c[d]),
    new Triangle(c[a], c[d], c[e]),
  ]);
}
export const center = (s: Solid): Point => [
  (s.lo[0] + s.hi[0]) / 2,
  (s.lo[1] + s.hi[1]) / 2,
  (s.lo[2] + s.hi[2]) / 2,
];
const bounds = (s: Solid) => new Box3(new Vector3(...s.lo), new Vector3(...s.hi));
export function inspect(s: Solid, world: Solid[], clearance: number) {
  const hull = bounds(s);
  const results = world.map((o) => {
    const gaps = s.lo.map((v, i) => Math.max(0, v - o.hi[i], o.lo[i] - s.hi[i]));
    const distance = Math.hypot(...gaps);
    // The fixture uses closed, rectangular solids. Include full containment when no face crosses the duct.
    const face = distance === 0 ? triangles(o).findIndex((t) => hull.intersectsTriangle(t)) : -1;
    const hit =
      face >= 0 ||
      hull.containsPoint(new Vector3(...center(o))) ||
      bounds(o).containsPoint(new Vector3(...center(s)));
    return { o, distance, face, state: hit ? "HIT" : distance < clearance ? "NEAR" : "CLEAR" };
  });
  return results.sort((a, b) => a.distance - b.distance)[0];
}
export function solve(path: Point[], world: Solid[], width = 2, height = 1, clearance = 0.25) {
  const legs = path.slice(1).map((b, i) => {
    const a = path[i];
    const axis = b.findIndex((v, j) => v !== a[j]);
    const pad: Point = [width / 2, width / 2, axis === 2 ? width / 2 : height / 2];
    pad[axis] = 0;
    const solid: Solid = {
      name: "SA-7",
      lo: a.map((v, j) => Math.min(v, b[j]) - pad[j]) as Point,
      hi: a.map((v, j) => Math.max(v, b[j]) + pad[j]) as Point,
    };
    return {
      a,
      b,
      axis,
      solid,
      length: Math.abs(a[axis] - b[axis]),
      ...inspect(solid, world, clearance),
    };
  });
  const nearest = legs.reduce((a, b) => (a.distance <= b.distance ? a : b));
  return {
    legs,
    nearest,
    length: legs.reduce((n, l) => n + l.length, 0),
    bends: legs.length - 1,
    changes: legs.filter((l) => l.axis === 2).length,
    hits: legs.filter((l) => l.state === "HIT").length,
  };
}
export type Result = ReturnType<typeof solve>;
export const tone = (state: string) =>
  state === "HIT" ? "alarm" : state === "NEAR" ? "caution" : undefined;
export const missing = "3 unloaded links in region";
export const model = "MEP_Chadds_Clone_Aug_11_R25";
export const link = "2026.07.31_3D Global in progress.ifc.rvt";
