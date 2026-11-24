import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { Effect, Exit, Layer, Option, Queue, Scope } from "effect";
import { expect, test } from "vite-plus/test";
import type { Caller } from "@pe/agent-contracts";
import { RevitBridgeLive, RevitProcessAlive } from "../src/bridge.ts";
import { recordRead, writeAct } from "../src/read-fences.ts";
import { connectTestBridge } from "./bridge-fixture.ts";
import { effectTest } from "./effect-test.ts";

const key = fixtureDocumentKey("C:/a.rvt");
const open = (openId: string) => ({ key, fence: fixtureFence({ openId }) });
const target = (openId: string) => ({
  kind: "document" as const,
  ref: { session: "s", openId },
  ...open(openId),
});
const pea = (thread: string): Caller => ({ kind: "pea", context: "c", thread });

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

test("PU-8: a read-only agent action is the read; that agent's later write needs no /call read", () => {
  expect(writeAct(pea("t4"), target("open-1"), true)).toEqual(open("open-1"));
  expect(writeAct(pea("t4"), target("open-1"), false)).toEqual(open("open-1"));
});

effectTest("a document write with no act fails at dispatch, never borrowing the live fence", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    const context = yield* Layer.buildWithScope(RevitBridgeLive, scope).pipe(
      Effect.provideService(RevitProcessAlive, () => true),
    );
    const { bridge, outgoing, target, openDocuments } = yield* connectTestBridge(42, {}).pipe(
      Effect.provide(context),
    );
    // PU-7: the live open has a fence; a catalogued write still never borrows it.
    expect(openDocuments.find((row) => row.openId === target.openId)?.fence).toBeTruthy();
    const exit = yield* Effect.exit(
      bridge.invoke("scripting.execute", {}, null, target.session, target.openId, "unfenced"),
    );
    expect(exit._tag === "Failure" && JSON.stringify(exit.cause)).toContain("names no exact act");
    expect(Option.isNone(yield* Queue.poll(outgoing))).toBe(true);
  }),
);
