import { expect, test } from "vite-plus/test";
import {
  boxTransform,
  flightPose,
  moved,
  revealFrames,
  type Drawing,
} from "../src/components/lang/move-pose";

const last = { x: 100, y: 50, w: 400, h: 300 };
const still: Drawing = { matrix: { a: 1, d: 1, e: 0, f: 0 }, base: 0 };

test("a box flight is drawn at its landing box translated and scaled by its transform", () => {
  const drawing = { ...still, matrix: { a: 0.5, d: 0.25, e: -40, f: 20 } };
  expect(flightPose("box", last, drawing)).toEqual({ x: 60, y: 70, w: 200, h: 75 });
});

test("a slide flight counts only the translation on top of the piece's own transform", () => {
  // The piece rests 300 px left (its own transform); the flight adds 120 px on top of that.
  const drawing = { ...still, matrix: { a: 1, d: 1, e: -180, f: 0 }, base: -300 };
  expect(flightPose("slide", last, drawing)).toEqual({ ...last, x: 220 });
});

test("a reveal flight is drawn as its box moved by its transform; a fade at its box", () => {
  const drawing = { ...still, matrix: { a: 0.5, d: 0.25, e: -40, f: 20 } };
  expect(flightPose("reveal", last, drawing)).toEqual({ x: 60, y: 70, w: 200, h: 75 });
  expect(flightPose("fade", last, { ...still, matrix: { a: 2, d: 2, e: 9, f: 9 } })).toEqual(last);
});

test("a box transform drawn on the landing box puts it back where it flew from", () => {
  const from = { x: 20, y: 10, w: 100, h: 60 };
  expect(boxTransform(from, last)).toBe("translate(-80px, -40px) scale(0.25, 0.2)");
  const [, e, f, a, d] = /translate\((.+)px, (.+)px\) scale\((.+), (.+)\)/
    .exec(boxTransform(from, last))!
    .map(Number);
  expect(flightPose("box", last, { ...still, matrix: { a: a!, d: d!, e: e!, f: f! } })).toEqual(
    from,
  );
});

/** One keyframe's `translate(x, y) scale(sx, sy)` or `scale(sx, sy) translate(x, y)` as numbers. */
const numbers = (transform: string) => transform.match(/-?[\d.e+-]+(?=px|,|\))/g)!.map(Number);

test("a reveal is first drawn as its home and lands as its own box", () => {
  const home = { x: 120, y: 60, w: 50, h: 40 };
  const { box } = revealFrames(home, last);
  const [x, y, sx, sy] = numbers(box[0]!);
  expect(
    flightPose("reveal", last, { ...still, matrix: { a: sx!, d: sy!, e: x!, f: y! } }),
  ).toEqual(home);
  expect(numbers(box.at(-1)!)).toEqual([0, 0, 1, 1]);
});

test("at every keyframe a reveal's content is drawn exactly where it is laid out", () => {
  const { box, content } = revealFrames({ x: 0, y: 40, w: 900, h: 30 }, last);
  expect(box).toHaveLength(content.length);
  box.forEach((frame, index) => {
    const [x, y, sx, sy] = numbers(frame);
    const [ix, iy, tx, ty] = numbers(content[index]!);
    // A content point p (from the box's corner) is drawn at T(x,y) S(sx,sy) S(ix,iy) T(tx,ty) p.
    for (const [px, py] of [
      [0, 0],
      [37, 210],
      [400, 300],
    ] as const) {
      expect(x! + sx! * ix! * (px + tx!), `x at ${index}`).toBeCloseTo(px, 6);
      expect(y! + sy! * iy! * (py + ty!), `y at ${index}`).toBeCloseTo(py, 6);
    }
  });
});

test("a home with no size still yields finite keyframes", () => {
  const { content } = revealFrames({ x: 100, y: 50, w: 0, h: 0 }, last);
  for (const frame of content)
    for (const value of numbers(frame)) expect(Number.isFinite(value)).toBe(true);
});

test("a piece moved by less than half a pixel holds still", () => {
  expect(moved(last, { ...last, x: 100.4 })).toBe(false);
  expect(moved(last, { ...last, h: 300.5 })).toBe(true);
});
