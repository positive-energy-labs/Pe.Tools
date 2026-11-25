import fc from "fast-check";
import { expect, test, vi } from "vite-plus/test";
import { settleOnce } from "./obligation.ts";
import { setRuntimeTraceSink } from "./trace-port.ts";

test.each(["throw", "reject", "resolve", "timeout", "retire"] as const)(
  "the first terminal signal wins when it is %s",
  async (first) => {
    const emitted: string[] = [];
    const restore = setRuntimeTraceSink((event) => {
      if (event.kind === "obligation" && event.emitted) emitted.push(event.signal);
    });
    vi.useFakeTimers();
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 1, max: 50 }),
          fc.nat(999),
          fc.boolean(),
          fc.boolean(),
          async (deadline, marker, resolveLate, completeFirst) => {
            emitted.length = 0;
            let resolve!: (value: number) => void;
            let reject!: (error: number) => void;
            const work = new Promise<number>((yes, no) => {
              resolve = yes;
              reject = no;
            });
            const obligation = settleOnce(() => {
              if (first === "throw") throw marker;
              return work;
            }, deadline);
            await Promise.resolve();
            if (first === "reject") reject(marker);
            if (first === "resolve") resolve(marker);
            if (first === "timeout") await vi.advanceTimersByTimeAsync(deadline);
            if (first === "retire") obligation.retire();
            await Promise.resolve();

            const terminal =
              first === "resolve"
                ? { kind: first, value: marker }
                : first === "throw" || first === "reject"
                  ? { kind: first, error: marker }
                  : { kind: first };
            expect(obligation.read()).toEqual(terminal);
            expect(await obligation.result).toBe(obligation.read());
            const initial = obligation.read();

            const completeLate = resolveLate ? () => resolve(marker + 1) : () => reject(marker + 1);
            const retireLate = () => obligation.retire();
            for (const late of completeFirst
              ? [completeLate, retireLate]
              : [retireLate, completeLate]) {
              if (late !== completeLate || first !== "throw") late();
              await Promise.resolve();
            }
            await vi.advanceTimersByTimeAsync(deadline);
            expect(obligation.read()).toBe(initial);
            expect(emitted).toEqual([first]);
          },
        ),
        { seed: 314159, numRuns: 24 },
      );
    } finally {
      vi.useRealTimers();
      restore();
    }
  },
);
