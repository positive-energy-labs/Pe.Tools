import { Box3, Vector3 } from "three";
import { corridor, type Point, type Witness, type Segments } from "./engine-client";

export function bounds([minX, minY, minZ, maxX, maxY, maxZ]: number[]) {
  return { minX, minY, minZ, maxX, maxY, maxZ };
}
export const room = bounds(corridor);
export const vec = (a: Point) => new Vector3(...a);
export const distance = (a: Point, b: Point) => vec(a).distanceTo(vec(b));
export const lengthOf = (points: Point[]) =>
  points.slice(1).reduce((s, p, i) => s + distance(p, points[i]), 0);
export const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
export const limit = (v: Point) =>
  v.map((n, i) => clamp(+n.toFixed(3), corridor[i], corridor[i + 3])) as Point;
export function divide(points: Point[]) {
  const path = [points[0]];
  const spans: { start: number; end: number; leg: number }[] = [];
  let start = 0;
  for (let i = 1; i < points.length; i++) {
    const a = vec(points[i - 1]),
      b = vec(points[i]),
      length = a.distanceTo(b),
      count = Math.ceil(length / 0.25);
    for (let j = 1; j <= count; j++) {
      path.push(
        j === count
          ? points[i]
          : a
              .clone()
              .lerp(b, j / count)
              .toArray(),
      );
      const end = start + length / count;
      spans.push({ start, end, leg: i - 1 });
      start = end;
    }
  }
  return { path, spans, length: start };
}
export function sectionAt(line: ReturnType<typeof divide>, station: number) {
  const index = Math.max(
    0,
    line.spans.findLastIndex((s) => s.start <= station),
  );
  const { start, end, leg } = line.spans[index];
  const a = vec(line.path[index]),
    b = vec(line.path[index + 1]);
  const center = a.clone().lerp(b, clamp((station - start) / (end - start), 0, 1));
  const normal = b.sub(a).normalize();
  const right = new Vector3()
    .crossVectors(normal, Math.abs(normal.z) > 0.999 ? new Vector3(0, 1, 0) : new Vector3(0, 0, 1))
    .normalize();
  const up = right.clone().cross(normal);
  return { index, leg, center, normal, right, up };
}
export type Section = ReturnType<typeof sectionAt>;
export const subject = (w: Witness) =>
  [w.linkInstanceUniqueId, w.uniqueId ?? w.elementId].join("/");
export function witnesses(legs: Segments) {
  const byId = new Map<string, Witness>();
  for (const w of legs.flatMap((s) => s.witnesses)) {
    const prev = byId.get(subject(w));
    if (!prev || w.distanceFt < prev.distanceFt) byId.set(subject(w), w);
  }
  return [...byId.values()].sort((a, b) => a.distanceFt - b.distanceFt);
}
export function box(values: number[]) {
  return new Box3(new Vector3().fromArray(values), new Vector3().fromArray(values, 3));
}
