/**
 * The write guard's expectation (raze MAP R4) is the native evidence of every read a proposal decided from, unchanged:
 * native code, not this function, derives what a write depends on and judges it.
 */
import { expect, it } from "vite-plus/test";

import { toCapture } from "./capture.ts";
import { evidenceOf, snapshotOf } from "./snapshot.fixture.ts";
import { ductWriteExpect } from "./write-expect.ts";

const fan = snapshotOf({
  evidence: evidenceOf({ facts: [{ element: 1, state: "a".repeat(16) }] }),
});
const far = snapshotOf({
  evidence: evidenceOf({ facts: [{ element: 2, state: "b".repeat(16) }] }),
});

it("forwards every decision read's evidence verbatim", () => {
  expect(ductWriteExpect([fan, far])).toEqual({ reads: [fan.evidence, far.evidence] });
});

it("keeps each read's evidence through the measured capture, outside its identity", () => {
  // Product reads are captures (walk-owner toCapture); the write sends their evidence back unchanged.
  const captured = toCapture(snapshotOf({ evidence: fan.evidence }));
  expect(ductWriteExpect([captured])).toEqual({ reads: [fan.evidence] });
  expect(captured.digest).toBe(toCapture(snapshotOf({})).digest);
});

it("refuses a read without evidence and a proposal with no read", () => {
  expect(() => ductWriteExpect([fan, snapshotOf({})])).toThrow(/carries no native evidence/);
  expect(() => ductWriteExpect([])).toThrow(/made no duct read/);
});
