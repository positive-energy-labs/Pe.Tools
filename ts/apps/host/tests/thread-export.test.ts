import { Schema } from "effect";
import { SessionView } from "@pe/agent-contracts/pea-session";
import type { Receipt } from "@pe/agent-contracts";
import { expect, test } from "vite-plus/test";
import { exportThread } from "../src/thread-export.ts";

test("thread export joins each T3 run to its own receipts and keeps unbound receipts visible", async () => {
  const ref = "thread:delegated-task:fixture";
  const session = Schema.decodeUnknownSync(SessionView)({
    ref,
    title: "Fixture",
    lineage: { root: ref },
    model: { provider: "codex", model: "fixture" },
    delivery: { busy: false },
    queueHeld: false,
    queue: [],
    items: [],
    children: [],
    background: [],
    runs: ["a", "b"].map((turn) => ({
      ref: { thread: ref, turn },
      phase: "completed",
      endedAt: "2026-11-26T10:00:00Z",
    })),
  });
  const ids = new Map([
    [ref, "opaque-thread"],
    [`${ref}:a`, "opaque-a"],
    [`${ref}:b`, "opaque-b"],
  ]);
  const row = (id: string, turnId?: string) =>
    ({
      id,
      join: { requestId: id, turnId },
    }) as Receipt;
  const receipts = [row("first", "opaque-b"), row("unbound"), row("last", "opaque-a")];
  const response = await exportThread(session, {
    opaqueId: async (_, id) => ids.get(id)!,
    read: async ({ threadId }) => {
      expect(threadId).toBe("opaque-thread");
      return receipts;
    },
    subscribe: () => () => {},
  });
  expect(response.headers.get("content-disposition")).toMatch(/^attachment; filename="session-/);
  expect(await response.json()).toMatchObject({
    schemaVersion: 2,
    threadId: ref,
    session: { ref, runs: [{ endedAt: "2026-11-26T10:00:00.000Z" }, {}] },
    runs: [
      { ref: { thread: ref, turn: "a" }, receipts: [{ id: "last" }] },
      { ref: { thread: ref, turn: "b" }, receipts: [{ id: "first" }] },
    ],
    unboundReceipts: [{ id: "unbound" }],
  });
});
