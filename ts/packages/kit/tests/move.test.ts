import { expect, test } from "vite-plus/test";
import {
  boxTransform,
  flightPose,
  moved,
  parseInset,
  revealInset,
  type Drawing,
} from "../src/components/lang/move-pose";

const last = { x: 100, y: 50, w: 400, h: 300 };
const still: Drawing = { matrix: { a: 1, d: 1, e: 0, f: 0 }, clip: null, base: 0 };

test("a box flight is drawn at its landing box translated and scaled by its transform", () => {
  const drawing = { ...still, matrix: { a: 0.5, d: 0.25, e: -40, f: 20 } };
  expect(flightPose("box", last, drawing)).toEqual({ x: 60, y: 70, w: 200, h: 75 });
});

test("a slide flight counts only the translation on top of the piece's own transform", () => {
  // The piece rests 300 px left (its own transform); the flight adds 120 px on top of that.
  const drawing = { ...still, matrix: { a: 1, d: 1, e: -180, f: 0 }, base: -300 };
  expect(flightPose("slide", last, drawing)).toEqual({ ...last, x: 220 });
});

test("a reveal flight is drawn at the part of its box its clip leaves", () => {
  const drawing = { ...still, clip: [10, 20, 30, 40] as const };
  expect(flightPose("reveal", last, drawing)).toEqual({ x: 140, y: 60, w: 340, h: 260 });
  expect(flightPose("reveal", last, still)).toEqual(last);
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

test("a reveal starts clipped to its home and never clips outside its own box", () => {
  // The home is the strip along the top of the box: the sheet unrolls down out of it.
  expect(revealInset({ x: 0, y: 40, w: 900, h: 30 }, last)).toBe("0px 0px 280px 0px");
  expect(revealInset({ x: 120, y: 60, w: 50, h: 40 }, last)).toBe("10px 330px 250px 20px");
  // The inset drawn back through the flight's pose is the home's part of the box.
  const clip = parseInset(`inset(${revealInset({ x: 120, y: 60, w: 50, h: 40 }, last)})`);
  expect(flightPose("reveal", last, { ...still, clip })).toEqual({ x: 120, y: 60, w: 50, h: 40 });
});

test("a computed clip reads as four insets in CSS shorthand order", () => {
  expect(parseInset("inset(5px)")).toEqual([5, 5, 5, 5]);
  expect(parseInset("inset(5px 6px)")).toEqual([5, 6, 5, 6]);
  expect(parseInset("inset(1px 2px 3px)")).toEqual([1, 2, 3, 2]);
  expect(parseInset("inset(1.5px 2px 3px 4px)")).toEqual([1.5, 2, 3, 4]);
  expect(parseInset("none")).toBeNull();
  expect(parseInset("circle(10px)")).toBeNull();
});

test("a piece moved by less than half a pixel holds still", () => {
  expect(moved(last, { ...last, x: 100.4 })).toBe(false);
  expect(moved(last, { ...last, h: 300.5 })).toBe(true);
});
