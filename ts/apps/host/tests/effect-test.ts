import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/host-contracts/tests/agent/document-fixture.ts";
import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { PictureCaptureStore } from "../src/captures-route.ts";
import { Cause, Context, Effect, Exit, Layer, Logger, References, Scope } from "effect";
import { TestClock } from "effect/testing";
import { onTestFinished, test, type TestContext } from "vite-plus/test";

const runRoot =
  <A, E>(body: () => Effect.Effect<A, E, Scope.Scope>) =>
  (context: TestContext) => {
    // The it.effect seam; @effect/vitest needs vitest 5.
    // effect-edge: test-runner
    const root = Effect.runFork(
      Effect.suspend(body).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
      { signal: context.signal },
    );
    // The runner owns the root: a timeout, a cancel or a failed assertion elsewhere interrupts it,
    // and the test does not finish until its scope's finalizers have run.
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

/**
 * `it.effect` for this repo: one root fiber per test under a `TestClock`, owned by the runner.
 * `@effect/vitest` 4.0.x peers on vitest 5 while vite-plus 0.2.1 runs vitest 4.1.9, so the runner
 * edge lives here until the toolchain moves; the shape matches `it.effect` so a later swap is a
 * rename.
 */
export const effectTest = <A, E>(
  name: string,
  body: () => Effect.Effect<A, E, Scope.Scope>,
  timeout?: number,
) => test(name, runRoot(body), timeout);
/** A test expected to fail (a deliberate timeout probe included). */
effectTest.fails = <A, E>(
  name: string,
  body: () => Effect.Effect<A, E, Scope.Scope>,
  timeout?: number,
) => test.fails(name, runRoot(body), timeout);
effectTest.skipIf =
  (condition: boolean, reason: string) =>
  <A, E>(name: string, body: () => Effect.Effect<A, E, Scope.Scope>, timeout?: number) =>
    test.skipIf(condition)(
      condition ? `${name} (requires ${reason})` : name,
      runRoot(body),
      timeout,
    );

/** Log lines the effect under test wrote, as `message` plus annotations. */
export const captureLogs = () => {
  const lines: { message: unknown; annotations: Record<string, unknown> }[] = [];
  const layer = Logger.layer([
    Logger.make((options) => {
      lines.push({
        message: options.message,
        annotations: { ...options.fiber.getRef(References.CurrentLogAnnotations) },
      });
    }),
  ]);
  return { lines, layer };
};

/** Build `layer` in a scope the running test closes; a module fixture's scope lives with its worker. */
const testScoped = <S, E>(layer: Layer.Layer<S, E>) => {
  const scope = Scope.makeUnsafe();
  try {
    // effect-edge: test-runner
    onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  } catch {
    // Outside a running test: a module fixture, closed with its worker.
  }
  // effect-edge: test-runner
  return Effect.runSync(Layer.buildWithScope(layer, scope));
};

/** The selected fixture open's exact act: a write on it names this key and fence. */
export const selectedAct = {
  key: fixtureDocumentKey("C:/model.rvt"),
  fence: fixtureFence({ openId: "selected-open" }),
};

/** Run one Effect to a Promise: the test-runner edge for Promise-style assertions. */
export const settle = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
  // effect-edge: test-runner
  Effect.runPromise(effect);

export const settleExit = <A, E>(effect: Effect.Effect<A, E>) => settle(Effect.exit(effect));
export const settleSync = <A, E>(effect: Effect.Effect<A, E>): A =>
  // effect-edge: test-runner
  Effect.runSync(effect);

export const pictureCaptures = (root: string) =>
  Context.get(testScoped(PictureCaptureStore.layer(stateFixture(root))), PictureCaptureStore);

/** The native fixture has no parameter catalog; disclose that without inventing model options. */
export const unavailableFieldOptions = {
  descriptor: {
    key: "parameter-identities",
    mode: "Constraint",
    allowsCustomValue: false,
    dependsOn: [],
    requiredRuntimeMode: "LiveDocument",
  },
  items: [],
  result: { kind: "Unsupported", message: "Fixture does not provide parameter options" },
};
