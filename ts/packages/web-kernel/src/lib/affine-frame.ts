export type Point2 = readonly [x: number, y: number];

export interface Bounds2 {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface Viewport2 {
  width: number;
  height: number;
}

export interface AffineFrame {
  scale: number;
  transform: string;
  toViewport: (point: Point2) => Point2;
  toContent: (point: Point2) => Point2;
}

export function boundsOf(points: Iterable<Point2>): Bounds2 {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of points) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  const bounds = { minX, minY, maxX, maxY };
  assertBounds(bounds);
  return bounds;
}

function assertBounds(bounds: Bounds2): void {
  if (
    !Number.isFinite(bounds.minX) ||
    !Number.isFinite(bounds.minY) ||
    !Number.isFinite(bounds.maxX) ||
    !Number.isFinite(bounds.maxY) ||
    bounds.maxX < bounds.minX ||
    bounds.maxY < bounds.minY
  )
    throw new Error("Affine frame requires finite, ordered content bounds.");
}
