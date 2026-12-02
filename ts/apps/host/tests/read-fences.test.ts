import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { Effect, Exit, Fiber, Layer, Option, Queue, Scope } from "effect";
import { expect, test } from "vite-plus/test";
import type { Caller } from "@pe/agent-contracts";
import { RevitProcessAlive } from "../src/bridge.ts";
import { RevitBridgeFixture as RevitBridgeLive } from "./bridge-layer.fixture.ts";
import { recordRead, writeAct } from "../src/read-fences.ts";
import { connectTestBridge, selectedAct } from "./bridge-fixture.ts";
import { effectTest } from "./effect-test.ts";
import { NativeReadRecorder } from "@pe/host-internal/dispatch";
import { TestClock } from "effect/testing";

const key = fixtureDocumentKey("C:/a.rvt");
const open = (openId: string) => ({ key, fence: fixtureFence({ openId }) });
const target = (openId: string) => ({
  kind: "document" as const,
  ...open(openId),
});
const pea = (thread: string): Caller => ({ kind: "pea", context: "c", thread });
const reply = (requestId: string, openId: string, resolvedDocumentKey = selectedAct.key) =>
  JSON.stringify({
    kind: "Response",
    response: {
      requestId,
      resolvedDocumentKey,
      resolvedFence: fixtureFence({ openId }),
      ok: true,
      statusCode: 200,
      payloadJson: JSON.stringify({ status: "Succeeded" }),
      metrics: {
        requestBytes: 0,
        responseBytes: 0,
        revitExecutionMs: 0,
        roundTripMs: 0,
        serializationMs: 0,
      },
    },
  });

test("Pea refuses a queued write when a later read moved its fence", () => {
  recordRead(pea("t1"), open("open-1"));
  const submitted = target("open-1");
  recordRead(pea("t1"), open("open-2"));
  expect(() => writeAct(pea("t1"), submitted, false)).toThrow(
    expect.objectContaining({ refusal: expect.objectContaining({ code: "stale-fence" }) }),
  );
  expect(writeAct(pea("t1"), target("open-2"), false)).toEqual(open("open-2"));
});

test("a write with no read by that caller is refused read-set; a human acts on its own cut", () => {
  recordRead(pea("t2"), open("open-1"));
  expect(() => writeAct(pea("t3"), target("open-1"), false)).toThrow(
    expect.objectContaining({ refusal: expect.objectContaining({ code: "read-set" }) }),
  );
  expect(writeAct(pea("t3"), target("open-1"), true)).toEqual(open("open-1"));
  expect(writeAct({ kind: "human", via: "local" }, target("open-9"), false)).toEqual(
    open("open-9"),
  );
});

test("selecting an undispatched read-only action does not admit a later write", () => {
  expect(writeAct(pea("t4"), target("open-1"), true)).toEqual(open("open-1"));
  expect(() => writeAct(pea("t4"), target("open-1"), false)).toThrow(
    "Read this document before writing it",
  );
});

effectTest("a document write with no act fails at dispatch, never borrowing the live fence", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    const context = yield* Layer.buildWithScope(RevitBridgeLive, scope).pipe(
      Effect.provideService(RevitProcessAlive, () => true),
    );
    const { bridge, incoming, outgoing, target, openDocuments } = yield* connectTestBridge(
      42,
      {},
    ).pipe(Effect.provide(context));
    // PU-7: the live open has a fence; a catalogued write still never borrows it.
    expect(openDocuments.find((row) => row.openId === target.fence.openId)?.fence).toBeTruthy();
    const exit = yield* Effect.exit(
      bridge.invoke(
        "scripting.execute",
        {},
        null,
        target.session,
        { kind: "key", key: target.key },
        "unfenced",
      ),
    );
    expect(exit._tag === "Failure" && JSON.stringify(exit.cause)).toContain("names no exact act");
    const pending = yield* Effect.forkScoped(
      bridge.invoke(
        "test.undeclared",
        {},
        null,
        target.session,
        { kind: "key", key: target.key },
        "uncatalogued",
      ),
    );
    const unknown = yield* Effect.raceFirst(Fiber.await(pending), Queue.take(outgoing));
    if ("kind" in unknown) {
      yield* Queue.offer(incoming, reply("uncatalogued", target.fence.openId));
      yield* Fiber.await(pending);
    }
    expect(JSON.stringify(unknown)).toContain("has no catalog declaration for document dispatch");
    const closed = yield* Effect.exit(
      bridge.invoke(
        "scripting.execute",
        {},
        open("closed"),
        target.session,
        { kind: "key", key: fixtureDocumentKey("closed") },
        "unresolved",
      ),
    );
    expect(closed._tag === "Failure" && JSON.stringify(closed.cause)).toContain("document-closed");
    expect(Option.isNone(yield* Queue.poll(outgoing))).toBe(true);
  }),
);

effectTest("script dispatch reports ranOn, but a write cannot record it as a read", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    const context = yield* Layer.buildWithScope(RevitBridgeLive, scope).pipe(
      Effect.provideService(RevitProcessAlive, () => true),
    );
    const { bridge, outgoing, incoming, target } = yield* connectTestBridge().pipe(
      Effect.provide(context),
    );
    const record = () => {
      throw Error("A write called the read recorder");
    };
    const running = yield* bridge
      .invoke(
        "scripting.execute",
        { permissionMode: "WriteTransaction" },
        selectedAct,
        target.session,
        { kind: "key", key: target.key },
        "write-script",
      )
      .pipe(Effect.provideService(NativeReadRecorder, record), Effect.forkScoped);
    const request = (yield* Queue.take(outgoing)).request;
    yield* Queue.offer(incoming, reply("write-script", target.fence.openId));
    const answer = yield* Fiber.join(running);
    expect(request).not.toHaveProperty("openDocumentId");
    expect(request).toMatchObject({
      targetDocumentKey: selectedAct.key,
      targetDocumentFence: selectedAct.fence,
    });
    expect(answer).toMatchObject({ target: { ranOn: selectedAct } });
  }),
);

effectTest("a native resend reaches Revit while the original request is unanswered", () =>
  Effect.gen(function* () {
    const context = yield* Layer.build(RevitBridgeLive).pipe(
      Effect.provideService(RevitProcessAlive, () => true),
    );
    const { bridge, incoming, outgoing, target } = yield* connectTestBridge().pipe(
      Effect.provide(context),
    );
    const invoke = () =>
      bridge.invoke(
        "scripting.execute",
        {},
        selectedAct,
        target.session,
        { kind: "key", key: target.key },
        "pending-resend",
      );
    const first = yield* Effect.forkScoped(invoke());
    const original = yield* Queue.take(outgoing);
    const retry = yield* Effect.forkScoped(invoke());
    const answer = yield* Effect.raceFirst(Fiber.await(retry), Queue.take(outgoing));
    yield* Queue.offer(incoming, reply("pending-resend", target.fence.openId));
    yield* Fiber.join(first);
    expect(answer).toEqual(original);
    yield* Fiber.join(retry);
  }),
);

effectTest("a queued native write sends after a fleet duplicate clears", () =>
  Effect.gen(function* () {
    const context = yield* Layer.build(RevitBridgeLive).pipe(
      Effect.provideService(RevitProcessAlive, () => true),
    );
    const { bridge, incoming, outgoing, target, openDocuments } = yield* connectTestBridge().pipe(
      Effect.provide(context),
    );
    const selection = { kind: "key" as const, key: target.key };
    const first = yield* Effect.forkScoped(
      bridge.invoke("revit.detail.elements", {}, null, target.session, selection, "blocker"),
    );
    yield* Queue.take(outgoing);
    const next = yield* Effect.forkScoped(
      bridge.invoke("scripting.execute", {}, selectedAct, target.session, selection, "deferred"),
    );
    const queued = Effect.map(
      bridge.list,
      (list) => list.find((socket) => socket.sessionId === target.session)?.lineJobs === 1,
    );
    yield* Effect.repeat(queued, { until: Boolean });
    const second = yield* connectTestBridge(
      43,
      {},
      {
        openDocuments: openDocuments.map((row) => ({
          ...row,
          fence: { ...row.fence!, incarnationId: "second-process" },
        })),
      },
    ).pipe(Effect.provide(context));
    yield* Queue.offer(incoming, reply("blocker", target.fence.openId));
    yield* Fiber.join(first);
    yield* Effect.repeat(queued, { until: (held) => !held });
    yield* TestClock.adjust("1 second");
    expect(next.pollUnsafe()).toBeUndefined();
    expect(yield* Queue.size(outgoing)).toBe(0);
    yield* Fiber.interrupt(second.connection);
    const answer = yield* Effect.raceFirst(Fiber.await(next), Queue.take(outgoing));
    expect(answer).toMatchObject({
      request: { requestId: "deferred", targetDocumentFence: selectedAct.fence },
    });
    yield* Queue.offer(incoming, reply("deferred", target.fence.openId));
    yield* Fiber.join(next);
  }),
);

for (const operation of ["revit.detail.elements"] as const)
  effectTest(
    `IgnoreVisibleFleetDuplicate: queued ${operation} defers while a second process holds the key`,
    () =>
      Effect.gen(function* () {
        const context = yield* Layer.build(RevitBridgeLive).pipe(
          Effect.provideService(RevitProcessAlive, () => true),
        );
        const { bridge, incoming, outgoing, target, openDocuments } =
          yield* connectTestBridge().pipe(Effect.provide(context));
        const selection = { kind: "key" as const, key: target.key };
        const first = yield* Effect.forkScoped(
          bridge.invoke("revit.detail.elements", {}, null, target.session, selection, "blocker"),
        );
        yield* Queue.take(outgoing);
        const next = yield* Effect.forkScoped(
          bridge.invoke(operation, {}, null, target.session, selection, "duplicate"),
        );
        yield* Effect.yieldNow;
        yield* connectTestBridge(
          43,
          {},
          {
            openDocuments: openDocuments.map((row) => ({
              ...row,
              fence: { ...row.fence!, incarnationId: "second-process" },
            })),
          },
        ).pipe(Effect.provide(context));
        yield* Queue.offer(incoming, reply("blocker", target.fence.openId));
        yield* Fiber.join(first);
        const answer = yield* Effect.raceFirst(Fiber.await(next), Queue.take(outgoing));
        if ("kind" in answer) {
          yield* Queue.offer(incoming, reply("duplicate", target.fence.openId));
          yield* Fiber.await(next);
        }
        expect(answer).not.toHaveProperty("request");
        expect(JSON.stringify(answer)).toContain("ambiguous");
      }),
  );

for (const mutant of [
  "HostEarlyRefusalPreemptsReplay",
  "HostEarlyRefusesLaggingAmbiguity",
  "HostRebindsFenceOnRetry",
] as const)
  effectTest(mutant, () =>
    Effect.gen(function* () {
      const context = yield* Layer.build(RevitBridgeLive).pipe(
        Effect.provideService(RevitProcessAlive, () => true),
      );
      const { bridge, incoming, outgoing, target, openDocuments } = yield* connectTestBridge().pipe(
        Effect.provide(context),
      );
      const selection = { kind: "key" as const, key: target.key };
      const invoke = (act = selectedAct) =>
        bridge.invoke(
          "scripting.execute",
          { permissionMode: "WriteTransaction" },
          act,
          target.session,
          selection,
          mutant,
        );
      const observe = (rows: typeof openDocuments) =>
        Queue.offer(
          incoming,
          JSON.stringify({
            kind: "StateSync",
            stateSync: { state: { ...state, openDocuments: rows } },
          }),
        );
      const state = (yield* bridge.list).find((row) => row.sessionId === target.session)!.state!;
      const reopened = { ...selectedAct.fence, openId: "reopened" };
      const newRow = { ...openDocuments[0]!, openId: reopened.openId, fence: reopened };
      if (mutant !== "HostEarlyRefusesLaggingAmbiguity") {
        const first = yield* Effect.forkScoped(invoke());
        yield* Queue.take(outgoing);
        yield* Queue.offer(incoming, reply(mutant, target.fence.openId));
        yield* Fiber.join(first);
      }
      const rows =
        mutant === "HostEarlyRefusesLaggingAmbiguity"
          ? [...openDocuments, newRow]
          : [newRow, ...openDocuments.slice(1)];
      yield* observe(rows);
      yield* Effect.repeat(
        Effect.map(bridge.list, (list) =>
          list.some((socket) =>
            socket.state?.openDocuments.some((row) => row.openId === reopened.openId),
          ),
        ),
        { until: Boolean },
      );
      const pending = yield* Effect.forkScoped(
        invoke(
          mutant === "HostRebindsFenceOnRetry" ? { key: target.key, fence: reopened } : selectedAct,
        ),
      );
      const answer = yield* Effect.raceFirst(Fiber.await(pending), Queue.take(outgoing));
      if ("kind" in answer) {
        yield* Queue.offer(incoming, reply(mutant, target.fence.openId));
        yield* Fiber.join(pending);
      }
      expect(answer).toMatchObject({ request: { targetDocumentFence: selectedAct.fence } });
    }),
  );

effectTest("an exact native read refuses an old fence before sending", () =>
  Effect.gen(function* () {
    const context = yield* Layer.build(RevitBridgeLive).pipe(
      Effect.provideService(RevitProcessAlive, () => true),
    );
    const { bridge, incoming, outgoing, target } = yield* connectTestBridge().pipe(
      Effect.provide(context),
    );
    const pending = yield* Effect.forkScoped(
      bridge.invoke(
        "revit.detail.elements",
        {},
        { key: target.key, fence: fixtureFence({ openId: "closed" }) },
        target.session,
        { kind: "key", key: target.key },
        "exact-read",
      ),
    );
    const answer = yield* Effect.raceFirst(Fiber.await(pending), Queue.take(outgoing));
    if ("kind" in answer) {
      yield* Queue.offer(incoming, reply("exact-read", target.fence.openId));
      yield* Fiber.await(pending);
    }
    expect(answer).not.toHaveProperty("request");
    expect(JSON.stringify(answer)).toContain("stale-fence");
  }),
);

effectTest("catalogued reads record only the confirmed open for their own fiber", () =>
  Effect.gen(function* () {
    const context = yield* Layer.build(RevitBridgeLive).pipe(
      Effect.provideService(RevitProcessAlive, () => true),
    );
    const { bridge, outgoing, incoming, target } = yield* connectTestBridge().pipe(
      Effect.provide(context),
    );
    const first: unknown[] = [];
    const second: unknown[] = [];
    const read = (id: string, document: typeof target.key, seen: unknown[]) =>
      bridge
        .invoke(
          "revit.detail.elements",
          {},
          null,
          target.session,
          { kind: "key", key: document },
          id,
        )
        .pipe(
          Effect.provideService(NativeReadRecorder, (act) => {
            seen.push(act);
          }),
          Effect.forkScoped,
        );
    const a = yield* read("reader-a", target.key, first);
    const request = (yield* Queue.take(outgoing)).request;
    const b = yield* read("reader-b", fixtureDocumentKey("C:/other.rvt"), second);
    expect(first).toEqual([]);
    expect(second).toEqual([]);
    yield* Queue.offer(incoming, reply("reader-a", "reopened-during-read"));
    yield* Fiber.join(a);
    const next = (yield* Queue.take(outgoing)).request;
    yield* Queue.offer(
      incoming,
      reply("reader-b", "other-open", fixtureDocumentKey("C:/other.rvt")),
    );
    yield* Fiber.join(b);
    expect(request).not.toHaveProperty("openDocumentId");
    expect(request).not.toHaveProperty("targetDocumentFence");
    expect(request).toMatchObject({ requestId: "reader-a", targetDocumentKey: target.key });
    expect(next?.requestId).toBe("reader-b");
    expect(first).toEqual([
      { key: target.key, fence: fixtureFence({ openId: "reopened-during-read" }) },
    ]);
    expect(second).toEqual([
      {
        key: fixtureDocumentKey("C:/other.rvt"),
        fence: fixtureFence({ openId: "other-open" }),
      },
    ]);
  }),
);
