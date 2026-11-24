import { expect, test } from "vite-plus/test";
import { basis, createBasisRatchet, type ReadingOutcome } from "./basis.ts";

test.each([1, 42, 314159])("the strictly greatest delivery wins (seed %i)", (seed) => {
  let state = seed;
  const random = (max: number) =>
    ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) >>> 8) % max;
  const stamps = [basis(0, 0, 0), basis(0, 0, 8), basis(0, 1, 0), basis(0, 1, 4), basis(1, 0, 0)];
  for (let run = 0; run < 32; run++) {
    const ratchet = createBasisRatchet<number, number>();
    let highest = -1;
    for (let step = 0; step < 20; step++) {
      const slot = random(stamps.length);
      const stamp = stamps[slot]!;
      const outcome: ReadingOutcome<number, number> = random(2)
        ? { kind: "success", value: step }
        : { kind: "failure", error: step };
      const previous = ratchet.read();
      const accepted = ratchet.offer(stamp, outcome);
      const context = JSON.stringify({ run, step, previous, slot, highest, outcome });
      if (slot > highest) {
        highest = slot;
        expect(accepted, context).toEqual({ ...outcome, basis: stamp });
        expect(ratchet.read(), context).toBe(accepted);
      } else {
        expect(accepted, context).toBeNull();
        expect(ratchet.read(), context).toBe(previous);
      }
    }
  }
});
