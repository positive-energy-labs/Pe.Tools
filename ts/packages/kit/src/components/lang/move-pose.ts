/** The pose arithmetic of `move.ts`: pure, so it is tested without a layout engine. */

export type Rect = Readonly<{ x: number; y: number; w: number; h: number }>;
/** How a piece flies. box: translate+scale · slide: translate composed onto the piece's own
 *  transform · reveal: clip out of its home's box, and back into it when it leaves · fade */
export type Travel = "box" | "slide" | "reveal" | "fade";
/** What a running flight draws now: its transform's translation and scale, and its clip insets. */
export type Drawing = Readonly<{
  matrix: Readonly<{ a: number; d: number; e: number; f: number }>;
  clip: readonly [top: number, right: number, bottom: number, left: number] | null;
  /** A slide piece's own x translation at rest, under the flight's. */
  base: number;
}>;

/** Where a piece in flight is drawn: the box it lands on, moved by what the flight draws now. */
export function flightPose(travel: Travel, last: Rect, now: Drawing): Rect {
  if (travel === "fade") return last;
  if (travel === "reveal") {
    if (!now.clip) return last;
    const [t, r, b, l] = now.clip;
    return { x: last.x + l, y: last.y + t, w: last.w - l - r, h: last.h - t - b };
  }
  const { a, d, e, f } = now.matrix;
  if (travel === "slide") return { ...last, x: last.x + e - now.base };
  return { x: last.x + e, y: last.y + f, w: last.w * a, h: last.h * d };
}

/** The insets that clip `last` down to the part `from` covers: a reveal's first frame. */
export function revealInset(from: Rect, last: Rect): string {
  return [
    from.y - last.y,
    last.x + last.w - (from.x + from.w),
    last.y + last.h - (from.y + from.h),
    from.x - last.x,
  ]
    .map((inset) => `${Math.round(Math.max(0, inset))}px`)
    .join(" ");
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

/** A computed `clip-path: inset(...)` as four pixel insets; any other clip reads as none. */
export function parseInset(clipPath: string): Drawing["clip"] {
  const body = /^inset\(([^)]*)\)$/.exec(clipPath.trim())?.[1];
  if (!body) return null;
  const [t = 0, r = t, b = t, l = r] = body
    .split(/\s+/)
    .slice(0, 4)
    .map((part) => parseFloat(part) || 0);
  return [t, r, b, l];
}
