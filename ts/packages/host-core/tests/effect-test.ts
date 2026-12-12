import { Cause, Effect, Exit, type Scope } from "effect";
import { TestClock } from "effect/testing";
import { test, type TestContext } from "vite-plus/test";

const runRoot =
  <A, E>(body: () => Effect.Effect<A, E, Scope.Scope>) =>
  (context: TestContext) => {
    // effect-edge: test-runner
    const root = Effect.runFork(
      Effect.suspend(body).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
      { signal: context.signal },
    );
    context.onTestFinished(
      () =>
        new Promise<void>((resolve) => {
          root.interruptUnsafe();
          root.addObserver(() => resolve());
        }),
    );
    return new Promise<void>((resolve, reject) =>
      root.addObserver((exit) =>
        Exit.isSuccess(exit) ? resolve() : reject(Cause.squash(exit.cause)),
      ),
    );
  };

/** Run an Effect test on `TestClock` with a managed `Scope` that closes on finish or interruption. */
export const effectTest = <A, E>(
  name: string,
  body: () => Effect.Effect<A, E, Scope.Scope>,
  timeout?: number,
) => test(name, runRoot(body), timeout);
