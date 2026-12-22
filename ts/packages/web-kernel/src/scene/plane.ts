import type { PlaneViewport } from "@pe/host-contracts/agent";

import type { Bounds2, Viewport2 } from "../lib/affine-frame.ts";
import type { Bounds } from "./types.ts";
import type { CameraBounds } from "./orbit.ts";

export type { PlaneViewport };
export type PlaneAxis = "top" | "north" | "east";
export const AXIS_LABEL: Record<PlaneAxis, string> = { top: "Top", north: "North", east: "East" };

export type Rect = { u0: number; u1: number; v0: number; v1: number; w0: number; w1: number };

export function toFrame(axis: PlaneAxis, p: ArrayLike<number>): [number, number, number] {
  const x = p[0]!,
    y = p[1]!,
    z = p[2]!;
  return axis === "top" ? [x, y, z] : axis === "north" ? [-x, z, y] : [y, z, x];
}
export function fromFrame(
  axis: PlaneAxis,
  u: number,
  v: number,
  w: number,
): [number, number, number] {
  return axis === "top" ? [u, v, w] : axis === "north" ? [-u, w, v] : [w, u, v];
}
export function frameRect(axis: PlaneAxis, b: Bounds): Rect {
  const a = toFrame(axis, [b.minX, b.minY, b.minZ]),
    c = toFrame(axis, [b.maxX, b.maxY, b.maxZ]);
  return {
    u0: Math.min(a[0], c[0]),
    u1: Math.max(a[0], c[0]),
    v0: Math.min(a[1], c[1]),
    v1: Math.max(a[1], c[1]),
    w0: Math.min(a[2], c[2]),
    w1: Math.max(a[2], c[2]),
  };
}

export const PLANE_ZOOM = [0.02, 24] as const;
export const clampZoom = (scale: number) => Math.min(PLANE_ZOOM[1], Math.max(PLANE_ZOOM[0], scale));

function fitBox(
  box: Bounds2,
  size: Viewport2,
  { pad, margin, up, clamp }: { pad: number; margin: number; up: boolean; clamp: boolean },
): PlaneViewport {
  const fit =
    Math.min(
      (size.width - 2 * pad) / Math.max(box.maxX - box.minX, 1),
      (size.height - 2 * pad) / Math.max(box.maxY - box.minY, 1),
    ) / margin;
  const scale = clamp ? clampZoom(fit) : fit;
  const cy = ((box.minY + box.maxY) / 2) * scale;
  return {
    kind: "plane",
    scale,
    tx: size.width / 2 - ((box.minX + box.maxX) / 2) * scale,
    ty: size.height / 2 + (up ? cy : -cy),
  };
}

export const fitView = (box: Bounds2, size: Viewport2, pad = 0): PlaneViewport =>
  fitBox(box, size, { pad, margin: 1, up: false, clamp: true });

export function fitPlane(axis: PlaneAxis, bounds: Bounds, size: Viewport2): PlaneViewport {
  const r = frameRect(axis, bounds);
  return fitBox({ minX: r.u0, maxX: r.u1, minY: r.v0, maxY: r.v1 }, size, {
    pad: 0,
    margin: 1.12,
    up: true,
    clamp: false,
  });
}

export const planeCentre = (v: PlaneViewport, size: Viewport2): [number, number] => [
  (size.width / 2 - v.tx) / v.scale,
  (v.ty - size.height / 2) / v.scale,
];

export function boundPlane(
  axis: PlaneAxis,
  v: PlaneViewport,
  size: Viewport2,
  limits: CameraBounds | null,
): PlaneViewport {
  if (!limits) return v;
  const rect = frameRect(axis, limits.pan);
  const [u, w] = planeCentre(v, size);
  const scale = Math.max(v.scale, Math.max(size.width, size.height) / limits.reach);
  const tx = size.width / 2 - Math.max(rect.u0, Math.min(rect.u1, u)) * scale;
  const ty = size.height / 2 + Math.max(rect.v0, Math.min(rect.v1, w)) * scale;
  return scale === v.scale && tx === v.tx && ty === v.ty ? v : { ...v, scale, tx, ty };
}

export const zoomPlane = (v: PlaneViewport, k: number, x: number, y: number): PlaneViewport => ({
  kind: "plane",
  scale: v.scale * k,
  tx: x - (x - v.tx) * k,
  ty: y - (y - v.ty) * k,
});

export const samePlane = (a: PlaneViewport, b: PlaneViewport) =>
  Math.abs(a.scale / b.scale - 1) < 1e-3 &&
  Math.abs(a.tx - b.tx) < 0.01 &&
  Math.abs(a.ty - b.ty) < 0.01;
