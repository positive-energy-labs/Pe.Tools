import fc from "fast-check";
import { expect, test } from "vite-plus/test";
import { basis, createBasisRatchet, type ReadingOutcome } from "./basis.ts";

test.each([1, 42, 314159])("the strictly greatest delivery wins (seed %i)", (seed) => {
  const stamps = [basis(0, 0, 0), basis(0, 0, 8), basis(0, 1, 0), basis(0, 1, 4), basis(1, 0, 0)];
  const delivery = fc.tuple(
    fc.constantFrom(...stamps.map((stamp, rank) => ({ stamp, rank }))),
    fc.boolean(),
  );

  fc.assert(
    fc.property(fc.array(delivery, { minLength: 1, maxLength: 20 }), (deliveries) => {
      const ratchet = createBasisRatchet<number, number>();
      let highest = -1;
      for (const [step, [{ stamp, rank }, success]] of deliveries.entries()) {
        const outcome: ReadingOutcome<number, number> = success
          ? { kind: "success", value: step }
          : { kind: "failure", error: step };
        const previous = ratchet.read();
        const accepted = ratchet.offer(stamp, outcome);
        if (rank > highest) {
          highest = rank;
          expect(accepted).toEqual({ ...outcome, basis: stamp });
          expect(ratchet.read()).toBe(accepted);
        } else {
          expect(accepted).toBeNull();
          expect(ratchet.read()).toBe(previous);
        }
      }
    }),
    { seed, numRuns: 32 },
  );
});
