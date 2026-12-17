/**
 * A picked crossing path's own geometry: its length and the point at a station along it. The web
 * measures nothing against the scene; clearance is the engine's (`sweepQuestion` in `frame.ts`).
 */
export type Point = readonly [number, number, number];

const sub = (a: Point, b: Point): Point => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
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
