import { expect, it } from "vite-plus/test";
import { neverSent, Refused, unsent } from "../src/services.ts";

const refusal = (dispatched?: Refused["dispatched"]) =>
  new Refused({
    problem: "x.refused",
    status: 409,
    message: "No.",
    ...(dispatched && { dispatched }),
  });

// `unsent` certifies only what its producer left unmarked; a fact already on the refusal wins.
it.each([
  [undefined, "no"],
  ["no", "no"],
  ["unknown", "unknown"],
  ["yes", "yes"],
] as const)("unsent keeps an explicit dispatch fact (%s → %s)", (before, after) => {
  const out = unsent(refusal(before));
  expect([out.dispatched, neverSent(out)]).toEqual([after, after === "no"]);
  expect([out.problem, out.status, out.message]).toEqual(["x.refused", 409, "No."]);
});

it("an unmarked refusal that never passes through unsent claims nothing", () => {
  expect(neverSent(refusal())).toBe(false);
});
