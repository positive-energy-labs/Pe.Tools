import { Schema } from "effect";
import { SessionView } from "@pe/agent-contracts/pea-session";
import { threadExportSchema } from "@pe/agent-contracts";
import { receiptGoldenEnvelope } from "../../../packages/agent-contracts/tests/receipt-fixture.ts";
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
    items: [
      {
        kind: "assistant",
        ref: "message-b",
        run: { thread: ref, turn: "b" },
        text: "The report is ready.",
        streaming: false,
      },
    ],
    children: [],
    background: [],
    runs: ["a", "b"].map((turn) => ({
      ref: { thread: ref, turn },
      phase: "completed",
      endedAt: "2026-11-26T10:00:00Z",
    })),
  });
  const ids = new Map([
    [ref, "10000000-0000-4000-8000-000000000011"],
    [`${ref}:a`, "10000000-0000-4000-8000-000000000012"],
    [`${ref}:b`, "10000000-0000-4000-8000-000000000013"],
  ]);
  const row = (ordinal: number, turn?: string) => ({
    ...receiptGoldenEnvelope,
    id: `10000000-0000-4000-8000-00000000002${ordinal}`,
    join: {
      ...receiptGoldenEnvelope.join,
      threadId: ids.get(ref)!,
      turnId: turn ? ids.get(`${ref}:${turn}`)! : undefined,
    },
  });
  const [first, unbound, last] = [row(1, "b"), row(2), row(3, "a")];
  const response = await exportThread(session, {
    opaqueId: async (_, id) => ids.get(id)!,
    read: async ({ threadId }) => {
      expect(threadId).toBe(ids.get(ref));
      return [first, unbound, last];
    },
    subscribe: () => () => {},
  });
  expect(response.headers.get("content-disposition")).toMatch(/^attachment; filename="session-/);
  expect(threadExportSchema.parse(await response.json())).toMatchObject({
    schemaVersion: 2,
    threadId: ref,
    session: {
      ref,
      items: [{ kind: "assistant", run: { thread: ref, turn: "b" } }],
      runs: [{ endedAt: "2026-11-26T10:00:00.000Z" }, {}],
    },
    runs: [
      { ref: { thread: ref, turn: "a" }, receipts: [{ id: last.id }] },
      { ref: { thread: ref, turn: "b" }, receipts: [{ id: first.id }] },
    ],
    unboundReceipts: [{ id: unbound.id }],
  });
});
