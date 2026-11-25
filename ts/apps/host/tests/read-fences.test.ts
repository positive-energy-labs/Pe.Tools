import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { Effect, Exit, Fiber, Layer, Option, Queue, Scope } from "effect";
import { expect, test } from "vite-plus/test";
import type { Caller } from "@pe/agent-contracts";
import { RevitBridgeLive, RevitProcessAlive } from "../src/bridge.ts";
import { recordRead, writeAct } from "../src/read-fences.ts";
import { connectTestBridge, selectedAct } from "./bridge-fixture.ts";
import { effectTest } from "./effect-test.ts";
import { NativeReadRecorder } from "@pe/host-internal/dispatch";

const key = fixtureDocumentKey("C:/a.rvt");
const open = (openId: string) => ({ key, fence: fixtureFence({ openId }) });
const target = (openId: string) => ({
  kind: "document" as const,
  ref: { session: "s", openId },
  ...open(openId),
});
const pea = (thread: string): Caller => ({ kind: "pea", context: "c", thread });
const reply = (requestId: string, openDocumentId: string) =>
  JSON.stringify({
    kind: "Response",
    response: {
      requestId,
      openDocumentId,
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

test("Pea's write carries the fence of its last read, never the fence its client sent", () => {
  recordRead(pea("t1"), open("open-1"));
  // Doc A closed and reopened; the MCP resolved the live open-2 and sent its fence.
  expect(writeAct(pea("t1"), target("open-2"), false)).toEqual(open("open-1"));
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
    expect(openDocuments.find((row) => row.openId === target.openId)?.fence).toBeTruthy();
    const mismatched = yield* Effect.forkScoped(
      bridge.invoke(
        "revit.detail.elements",
        {},
        null,
        target.session,
        target.openId,
        "wrong-read",
        "C:/other.rvt",
      ),
    );
    const observed = yield* Effect.raceFirst(Fiber.await(mismatched), Queue.take(outgoing));
    if ("kind" in observed) {
      yield* Queue.offer(incoming, reply("wrong-read", target.openId));
      yield* Fiber.await(mismatched);
    }
    expect(JSON.stringify(observed)).toContain("The selected open no longer matches the read key");
    const exit = yield* Effect.exit(
      bridge.invoke("scripting.execute", {}, null, target.session, target.openId, "unfenced", {
        kind: "unkeyed",
      }),
    );
    expect(exit._tag === "Failure" && JSON.stringify(exit.cause)).toContain("names no exact act");
    const pending = yield* Effect.forkScoped(
      bridge.invoke("test.undeclared", {}, null, target.session, target.openId, "uncatalogued", {
        kind: "unkeyed",
      }),
    );
    const unknown = yield* Effect.raceFirst(Fiber.await(pending), Queue.take(outgoing));
    if ("kind" in unknown) {
      yield* Queue.offer(incoming, reply("uncatalogued", target.openId));
      yield* Fiber.await(pending);
    }
    expect(JSON.stringify(unknown)).toContain("has no catalog declaration for document dispatch");
    const closed = yield* Effect.exit(
      bridge.invoke(
        "scripting.execute",
        {},
        open("closed"),
        target.session,
        "closed",
        "unresolved",
        { kind: "unkeyed" },
      ),
    );
    expect(closed._tag === "Failure" && JSON.stringify(closed.cause)).toContain("no resolved open");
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
        target.openId,
        "write-script",
        { kind: "unkeyed" },
      )
      .pipe(Effect.provideService(NativeReadRecorder, record), Effect.forkScoped);
    expect((yield* Queue.take(outgoing)).request?.targetDocumentFence).toEqual(selectedAct.fence);
    yield* Queue.offer(incoming, reply("write-script", target.openId));
    expect(yield* Fiber.join(running)).toMatchObject({ target: { ranOn: selectedAct } });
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
    const read = (id: string, openId: string, seen: unknown[]) =>
      bridge
        .invoke("revit.detail.elements", {}, null, target.session, openId, id, { kind: "unkeyed" })
        .pipe(
          Effect.provideService(NativeReadRecorder, (act) => {
            seen.push(act);
          }),
          Effect.forkScoped,
        );
    const a = yield* read("reader-a", target.openId, first);
    expect((yield* Queue.take(outgoing)).request?.requestId).toBe("reader-a");
    const b = yield* read("reader-b", "other-open", second);
    expect(first).toEqual([]);
    expect(second).toEqual([]);
    yield* Queue.offer(incoming, reply("reader-a", target.openId));
    yield* Fiber.join(a);
    expect(first).toEqual([selectedAct]);
    expect(second).toEqual([]);
    expect((yield* Queue.take(outgoing)).request?.requestId).toBe("reader-b");
    yield* Queue.offer(incoming, reply("reader-b", "other-open"));
    yield* Fiber.join(b);
    expect(first).toEqual([selectedAct]);
    expect(second).toEqual([
      {
        key: fixtureDocumentKey("C:/other.rvt"),
        fence: fixtureFence({ openId: "other-open" }),
      },
    ]);
  }),
);
