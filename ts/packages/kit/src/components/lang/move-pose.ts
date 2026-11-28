/** The pose arithmetic of `move.ts`: pure, so it is tested without a layout engine. */

export type Rect = Readonly<{ x: number; y: number; w: number; h: number }>;
/** How a piece flies. box: translate+scale · slide: translate composed onto the piece's own
 *  transform · reveal: its box grows out of its home's with its content held still, and is laid
 *  back into it when it leaves · fade */
export type Travel = "box" | "slide" | "reveal" | "fade";
/** What a running flight draws now: its transform's translation and scale. */
export type Drawing = Readonly<{
  matrix: Readonly<{ a: number; d: number; e: number; f: number }>;
  /** A slide piece's own x translation at rest, under the flight's. */
  base: number;
}>;

/** Where a piece in flight is drawn: the box it lands on, moved by what the flight draws now. */
export function flightPose(travel: Travel, last: Rect, now: Drawing): Rect {
  if (travel === "fade") return last;
  const { a, d, e, f } = now.matrix;
  if (travel === "slide") return { ...last, x: last.x + e - now.base };
  return { x: last.x + e, y: last.y + f, w: last.w * a, h: last.h * d };
}

/** Keyframes per reveal. Between two keyframes each list interpolates linearly, so content held
 *  still by the inverse drifts by at most about 1/STEPS² of its offset from the box's corner. */
const STEPS = 24;

/**
 * A reveal's keyframes, evenly spaced: the box grows from `from` to `last` (origin 0 0), and each
 * child is drawn where it is laid out by the exact inverse at every keyframe (origin the box's
 * corner), so the box's own clip shows the still content as a clip-path reveal would.
 */
export function revealFrames(from: Rect, last: Rect) {
  const box: string[] = [];
  const content: string[] = [];
  for (let step = 0; step <= STEPS; step++) {
    const done = step / STEPS;
    const x = (from.x - last.x) * (1 - done);
    const y = (from.y - last.y) * (1 - done);
    const sx = Math.max(from.w + (last.w - from.w) * done, 1) / last.w;
    const sy = Math.max(from.h + (last.h - from.h) * done, 1) / last.h;
    box.push(`translate(${x}px, ${y}px) scale(${sx}, ${sy})`);
    content.push(`scale(${1 / sx}, ${1 / sy}) translate(${-x}px, ${-y}px)`);
  }
  return { box, content };
}

/** The transform that draws a box laid out at `last` where `from` is (origin 0 0). */
export function boxTransform(from: Rect, last: Rect): string {
  return `translate(${from.x - last.x}px, ${from.y - last.y}px) scale(${from.w / last.w}, ${from.h / last.h})`;
}

/** Whether two boxes differ by at least half a pixel on any side. */
export const moved = (from: Rect, last: Rect) =>
  Math.abs(from.x - last.x) >= 0.5 ||
  Math.abs(from.y - last.y) >= 0.5 ||
  Math.abs(from.w - last.w) >= 0.5 ||
  Math.abs(from.h - last.h) >= 0.5;
