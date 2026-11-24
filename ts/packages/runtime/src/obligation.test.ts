import { expect, test, vi } from "vite-plus/test";
import { settleOnce } from "./obligation.ts";
import { setRuntimeTraceSink } from "./trace-port.ts";

test.each([1, 42, 314159])("the first terminal signal wins (seed %i)", async (seed) => {
  let state = seed;
  const random = (max: number) =>
    ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) >>> 8) % max;
  const signals = ["throw", "reject", "resolve", "timeout", "retire"] as const;
  const emitted: string[] = [];
  const restore = setRuntimeTraceSink((event) => {
    if (event.kind === "obligation" && event.emitted) emitted.push(event.signal);
  });
  vi.useFakeTimers();
  try {
    for (const first of signals) {
      for (let run = 0; run < 8; run++) {
        emitted.length = 0;
        const deadline = random(50) + 1;
        const marker = random(1000);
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

        const context = JSON.stringify({ first, run, deadline, marker });
        const terminal =
          first === "resolve"
            ? { kind: first, value: marker }
            : first === "throw" || first === "reject"
              ? { kind: first, error: marker }
              : { kind: first };
        expect(obligation.read(), context).toEqual(terminal);
        expect(await obligation.result, context).toBe(obligation.read());
        const initial = obligation.read();

        const completeLate = random(2) ? () => resolve(marker + 1) : () => reject(marker + 1);
        const retireLate = () => obligation.retire();
        for (const late of random(2) ? [completeLate, retireLate] : [retireLate, completeLate]) {
          if (late !== completeLate || first !== "throw") late();
          await Promise.resolve();
        }
        await vi.advanceTimersByTimeAsync(deadline);
        expect(obligation.read(), context).toBe(initial);
        expect(emitted, context).toEqual([first]);
      }
    }
  } finally {
    vi.useRealTimers();
    restore();
  }
});
