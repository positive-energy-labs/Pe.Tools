import { DispatchLimits } from "@pe/host-internal/dispatch";
import { Cause, Effect, Exit, Fiber, Queue } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";
import { RevitProcessAlive } from "../src/bridge.ts";
import { effectTest } from "./effect-test.ts";
import { TestSdkBridge, TestSdkBridgeLive } from "./sdk-test-bridge.ts";

const turn = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
const failure = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit.value;
const harness = Effect.gen(function* () {
  const control = yield* TestSdkBridge;
  const session = yield* control.attach();
  const { bridge, sessionId } = session;
  const call = (id: string, body: unknown = {}) =>
    Effect.forkScoped(bridge.invoke("test.op", body, null, sessionId, { kind: "none" }, id));
  return {
    ...session,
    call,
    sent: Queue.take(session.outgoing),
    answer: (id: string) => session.complete(id, { kind: "ok", value: {}, ranOn: null }),
    stop: (id: string) =>
      bridge.invoke("op.cancel", { requestId: id }, null, undefined, { kind: "none" }, undefined),
    snapshot: bridge.snapshot(sessionId),
  };
});

const withSdk = <A, E, R>(body: Effect.Effect<A, E, R>, alive = () => true) =>
  body.pipe(
    Effect.provide(TestSdkBridgeLive),
    Effect.provideService(RevitProcessAlive, alive),
    Effect.provideService(DispatchLimits, { entries: 5, itemBytes: 512 }),
  );

effectTest("interrupting a waiter preserves FIFO order and withdraws its payload", () =>
  withSdk(
    Effect.gen(function* () {
      const h = yield* harness;
      const a = yield* h.call("a");
      expect((yield* h.sent).requestId).toBe("a");
      const b = yield* h.call("b", { payload: "discard this" });
      yield* turn;
      const c = yield* h.call("c");
      yield* turn;
      const d = yield* h.call("d");
      yield* turn;
      const before = yield* h.snapshot;
      expect(before.lineJobs).toBe(3);
      yield* Fiber.interrupt(b);
      const after = yield* h.snapshot;
      expect(after.lineJobs).toBe(2);
      expect(after.lineBytes!).toBeLessThan(before.lineBytes!);
      expect(yield* Queue.size(h.outgoing)).toBe(0);
      yield* h.answer("a");
      yield* Fiber.join(a);
      for (const [id, fiber] of [
        ["c", c],
        ["d", d],
      ] as const) {
        expect((yield* h.sent).requestId).toBe(id);
        yield* h.answer(id);
        yield* Fiber.join(fiber);
      }
      expect(yield* Queue.size(h.outgoing)).toBe(0);
    }),
  ),
);

effectTest("duplicate IDs and oversized queue entries refuse before dispatch", () =>
  withSdk(
    Effect.gen(function* () {
      const h = yield* harness;
      const running = yield* h.call("same");
      expect((yield* h.sent).requestId).toBe("same");
      for (const [id, payload, status] of [
        ["same", {}, 409],
        ["oversized", { bytes: "x".repeat(512) }, 413],
      ] as const) {
        const refused = yield* h.call(id, payload);
        expect(failure(yield* Fiber.await(refused))).toMatchObject({
          status,
          nativeOutcome: "never-dispatched",
          evidence: { notDispatched: true },
        });
      }
      expect(yield* h.snapshot).toMatchObject({ lineJobs: 0, lineBytes: 0 });
      expect(yield* Queue.size(h.outgoing)).toBe(0);
      yield* h.answer("same");
      yield* Fiber.join(running);
    }),
  ),
);

effectTest("cancelling a queued request settles never-dispatched without calling Revit", () =>
  withSdk(
    Effect.gen(function* () {
      const h = yield* harness;
      const a = yield* h.call("a");
      yield* h.sent;
      const b = yield* h.call("b");
      yield* turn;
      expect(yield* h.snapshot).toMatchObject({ lineJobs: 1 });
      yield* h.stop("b");
      expect(failure(yield* Fiber.await(b))).toMatchObject({
        status: 499,
        nativeOutcome: "never-dispatched",
        evidence: { notDispatched: true },
      });
      expect(yield* Queue.size(h.cancels)).toBe(0);
      expect(yield* h.snapshot).toMatchObject({ lineJobs: 0, lineBytes: 0 });
      yield* h.answer("a");
      yield* Fiber.join(a);
      expect(yield* Queue.size(h.outgoing)).toBe(0);
    }),
  ),
);

effectTest(
  "a lost reply stays pending through reconnect and only becomes unknown on process death",
  () => {
    let alive = true;
    return withSdk(
      Effect.gen(function* () {
        const h = yield* harness;
        const a = yield* h.call("a");
        yield* h.sent;
        const b = yield* h.call("b");
        yield* turn;
        yield* h.disconnect;
        yield* TestClock.adjust("10 seconds");
        expect(a.pollUnsafe()).toBeUndefined();
        expect(b.pollUnsafe()).toBeUndefined();
        yield* h.reconnect;
        yield* TestClock.adjust("10 seconds");
        expect(a.pollUnsafe()).toBeUndefined();
        expect(yield* Queue.size(h.outgoing)).toBe(0);
        yield* h.disconnect;
        alive = false;
        yield* TestClock.adjust("1 second");
        expect(failure(yield* Fiber.await(a))).toMatchObject({
          nativeOutcome: "unknown-until-reconciled",
          evidence: { uncertainty: "process-exit" },
        });
        yield* h.end;
        expect(failure(yield* Fiber.await(b))).toMatchObject({ evidence: { notDispatched: true } });
      }),
      () => alive,
    );
  },
);

effectTest("a terminal reply stays latched for its request across reconnect", () =>
  withSdk(
    Effect.gen(function* () {
      const h = yield* harness;
      const handle = yield* h.bridge.invokeHandle(
        "test.op",
        {},
        h.sessionId,
        { kind: "none" },
        "a",
        undefined,
        undefined,
      );
      yield* h.sent;
      yield* h.disconnect;
      yield* h.reconnect;
      expect(yield* h.answer("a")).toBe(true);
      yield* handle.answer;
      expect(yield* handle.terminal).toBe("native-acknowledged");
      expect(yield* h.answer("a")).toBe(false);
      expect(yield* handle.terminal).toBe("native-acknowledged");
    }),
  ),
);

effectTest("Stop without a connected Revit session returns NoRevitSession", () =>
  withSdk(
    Effect.gen(function* () {
      const h = yield* harness;
      yield* h.disconnect;
      expect(failure(yield* Effect.exit(h.stop("no-request")))).toMatchObject({
        _tag: "NoRevitSession",
        status: 503,
      });
    }),
  ),
);
