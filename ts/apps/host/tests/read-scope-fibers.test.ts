import { Effect, Fiber } from "effect";
import { expect, test } from "vite-plus/test";
import { readScope } from "@pe/host-internal/dispatch";

// P0-17b: dispatch.ts reads `readScope` inside an Effect the journal runs under `readScope.run`
// (action-journal prepare). Two concurrent prepares must each see their own recorder after every
// fiber boundary the Effect scheduler can introduce: a yield, a timer, a forked child, a promise.
test("readScope survives Effect fiber boundaries without crossing between concurrent callers", async () => {
  const probe = Effect.gen(function* () {
    const seen = [readScope.getStore()];
    yield* Effect.yieldNow;
    seen.push(readScope.getStore());
    yield* Effect.sleep(1);
    seen.push(readScope.getStore());
    seen.push(yield* Effect.promise(async () => readScope.getStore()));
    const child = yield* Effect.forkChild(
      Effect.yieldNow.pipe(Effect.andThen(Effect.sync(() => readScope.getStore()))),
    );
    seen.push(yield* Fiber.join(child));
    return seen;
  });
  const recorders = [() => {}, () => {}, () => {}];
  const results = await Promise.all(
    recorders.map((recorder) => readScope.run(recorder, () => Effect.runPromise(probe))),
  );
  results.forEach((seen, i) => expect(seen.every((store) => store === recorders[i])).toBe(true));
  expect(readScope.getStore()).toBeUndefined();
});
