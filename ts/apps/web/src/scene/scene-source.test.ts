import { expect, test } from "vite-plus/test";
import { pictured, REHEARSAL_PICTURE_UNAVAILABLE } from "./scene-source";

const ALTERNATIVE = { id: "5b0b4c7e-2f7d-4f43-9a55-3f4b8f7a6c21", revision: 1 };

test("a rehearsal's scene is refused in plain words, never drawn as observed or proposed", () => {
  const observed = {
    origin: "observed",
    alternative: null,
    intent: "live",
    point: null,
    laterEvidence: [],
  } as const;
  const proposed = {
    origin: "proposed",
    alternative: { ...ALTERNATIVE, proposalsSha256: null },
    intent: "analysis",
    point: "point-1",
    laterEvidence: [],
  } as const;
  expect(pictured(observed)).toBe(observed);
  expect(pictured(proposed)).toBe(proposed);
  expect(() =>
    pictured({
      origin: "rehearsed",
      alternative: { ...ALTERNATIVE, run: crypto.randomUUID(), recipeSha256: "a".repeat(64) },
      intent: "analysis",
      point: null,
      laterEvidence: [],
    }),
  ).toThrow(REHEARSAL_PICTURE_UNAVAILABLE);
  expect(REHEARSAL_PICTURE_UNAVAILABLE).toMatch(/ask the rehearsal for sections/i);
});
