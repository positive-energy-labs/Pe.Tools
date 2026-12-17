/**
 * The sampled gap along a picked crossing path, read from the scene's own geometry. It is a function
 * of the scene, the subject and the path alone: what the viewer hides, isolates or cuts is not an
 * argument, so it cannot change the answer. One ray per segment is a sample, never a clearance
 * verdict; `full-clear` and `full-blocked` belong to the host's own sweep.
 */
import type { SceneMeshes } from "@pe/web-kernel/scene/types";

export type Point = readonly [number, number, number];
export type CrossingSample = {
  valueFt: number;
  method: string;
  verdict: "sampled-gap";
  /** The element the path met first, or null when it reached its end clear. */
  met: string | null;
};
/** A first surface closer than this to the path start is the subject's own contact, not a gap. */
const CONTACT_FT = 1e-4;
/**
 * A picked end point lies on the obstruction's float32 surface, a few 1e-5 ft either side of it at
 * project coordinates; a surface this close past the end is the one the person picked, not clear air.
 */
const END_FT = 1e-3;
export const SAMPLE_METHOD = "ray:scene-mesh+primitive-box";

const sub = (a: Point, b: Point): Point => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: Point, b: Point): Point => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const dot = (a: Point, b: Point) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const pathLength = (path: readonly Point[]) =>
  path.slice(1).reduce((sum, p, i) => sum + Math.hypot(...sub(p, path[i]!)), 0);
/** The point `station` feet along the path. */
export function pointAt(path: readonly Point[], station: number): Point {
  let left = station;
  for (let i = 1; i < path.length; i++) {
    const d = sub(path[i]!, path[i - 1]!);
    const length = Math.hypot(...d);
    if (left <= length || i === path.length - 1) {
      const t = length ? Math.min(1, left / length) : 0;
      const a = path[i - 1]!;
      return [a[0] + d[0] * t, a[1] + d[1] * t, a[2] + d[2] * t];
    }
    left -= length;
  }
  return path[0]!;
}

/** Ray slab test: the entry distance along a unit direction, or Infinity. */
function boxHit(o: Point, d: Point, b: SceneMeshes["bounds"], far: number) {
  let near = 0;
  let farT = far;
  const lo = [b.minX, b.minY, b.minZ];
  const hi = [b.maxX, b.maxY, b.maxZ];
  for (let k = 0; k < 3; k++) {
    if (Math.abs(d[k]!) < 1e-12) {
      if (o[k]! < lo[k]! || o[k]! > hi[k]!) return Infinity;
      continue;
    }
    let t0 = (lo[k]! - o[k]!) / d[k]!;
    let t1 = (hi[k]! - o[k]!) / d[k]!;
    if (t0 > t1) [t0, t1] = [t1, t0];
    near = Math.max(near, t0);
    farT = Math.min(farT, t1);
    if (near > farT) return Infinity;
  }
  return near;
}

/** Möller–Trumbore over the instance's own float32 triangles. */
function meshHit(
  o: Point,
  d: Point,
  positions: Float32Array,
  first: number,
  count: number,
  far: number,
) {
  let best = Infinity;
  for (let v = first; v < first + count; v += 3) {
    const at = (n: number): Point => [
      positions[n * 3]!,
      positions[n * 3 + 1]!,
      positions[n * 3 + 2]!,
    ];
    const a = at(v);
    const e1 = sub(at(v + 1), a);
    const e2 = sub(at(v + 2), a);
    const p = cross(d, e2);
    const det = dot(e1, p);
    if (Math.abs(det) < 1e-12) continue;
    const inv = 1 / det;
    const s = sub(o, a);
    const u = dot(s, p) * inv;
    if (u < 0 || u > 1) continue;
    const q = cross(s, e1);
    const w = dot(d, q) * inv;
    if (w < 0 || u + w > 1) continue;
    const t = dot(e2, q) * inv;
    if (t > CONTACT_FT && t < best && t <= far) best = t;
  }
  return best;
}

/** Feet from the path start to the first surface of any element but the subject. */
export function sampleCrossing(
  meshes: SceneMeshes,
  subject: string,
  path: readonly Point[],
): CrossingSample {
  if (path.length < 2) throw Error("A crossing path needs two points");
  let travelled = 0;
  for (let i = 1; i < path.length; i++) {
    const o = path[i - 1]!;
    const span = sub(path[i]!, o);
    const length = Math.hypot(...span);
    if (!length) continue;
    const d: Point = [span[0] / length, span[1] / length, span[2] / length];
    let nearest = Infinity;
    let met: string | null = null;
    for (const instance of meshes.instances) {
      if (instance.key === subject) continue;
      const bounds = instance.primitive?.bounds;
      const reach = length + END_FT;
      const t = bounds
        ? boxHit(o, d, bounds, reach)
        : meshHit(o, d, meshes.positions, instance.firstVertex, instance.vertexCount, reach);
      if (t < nearest) [nearest, met] = [t, instance.key];
    }
    if (nearest <= length + END_FT)
      return {
        valueFt: travelled + Math.min(nearest, length),
        method: SAMPLE_METHOD,
        verdict: "sampled-gap",
        met,
      };
    travelled += length;
  }
  return { valueFt: travelled, method: SAMPLE_METHOD, verdict: "sampled-gap", met: null };
}
