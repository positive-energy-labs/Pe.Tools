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

export const effectTest = <A, E>(
  name: string,
  body: () => Effect.Effect<A, E, Scope.Scope>,
  timeout?: number,
) => test(name, runRoot(body), timeout);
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

const testScoped = <S, E>(layer: Layer.Layer<S, E>) => {
  const scope = Scope.makeUnsafe();
  try {
    // effect-edge: test-runner
    onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  } catch {}
  // effect-edge: test-runner
  return Effect.runSync(Layer.buildWithScope(layer, scope));
};

export const selectedAct = {
  key: fixtureDocumentKey("C:/model.rvt"),
  fence: fixtureFence({ openId: "selected-open" }),
};

export { settle, settleExit, settleSync } from "./settle.ts";

export const pictureCaptures = (root: string) =>
  Context.get(testScoped(PictureCaptureStore.layer(stateFixture(root))), PictureCaptureStore);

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
