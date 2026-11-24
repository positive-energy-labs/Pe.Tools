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

test("Pea's write is refused stale-fence when the document reopened after its last read", () => {
  recordRead(pea("t1"), open("open-1"));
  // Doc A closed and reopened: admission resolves the live open, open-2.
  expect(() => writeAct(pea("t1"), target("open-2"), false)).toThrow(
    expect.objectContaining({ refusal: expect.objectContaining({ code: "stale-fence" }) }),
  );
  expect(writeAct(pea("t1"), target("open-1"), false)).toEqual(open("open-1"));
});

test("a write with no read by that caller is refused read-set; a human acts on its own cut", () => {
  recordRead(pea("t2"), open("open-1"));
  expect(() => writeAct(pea("t3"), target("open-1"), false)).toThrow(
    expect.objectContaining({ refusal: expect.objectContaining({ code: "read-set" }) }),
  );
  expect(writeAct(pea("t3"), target("open-1"), true)).toEqual(open("open-1"));
  expect(writeAct({ kind: "human", via: "local" }, target("open-9"), false)).toEqual(open("open-9"));
});

effectTest("a document write with no act fails at dispatch, never borrowing the live fence", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    const context = yield* Layer.buildWithScope(RevitBridgeLive, scope).pipe(
      Effect.provideService(RevitProcessAlive, () => true),
    );
    const { bridge, outgoing, target } = yield* connectTestBridge(42, {}).pipe(
      Effect.provide(context),
    );
    const exit = yield* Effect.exit(
      bridge.invoke("scripting.execute", {}, target.session, target.openId, "unfenced"),
    );
    expect(exit._tag === "Failure" && JSON.stringify(exit.cause)).toContain("names no exact act");
    expect(Option.isNone(yield* Queue.poll(outgoing))).toBe(true);
  }),
);
