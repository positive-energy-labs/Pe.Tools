import { LaneId } from "@pe/agent-contracts/pea-session";
import { fixtureDocumentKey } from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { SessionRow, SessionView } from "@pe/agent-contracts/pea-session";
/**
 * The one notice feed (ADR 0035 rule 7) over the host's own stores: the rows and their words, the
 * revisions people's followers key on, and the Reading that serves them. The receipt-to-card
 * projection this file used to test is deleted; receipts reach a person as feed rows.
 */
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  actionReceiptSchema,
  held,
  registerRowSchema,
  persistedActionReceiptSchema,
  routeAddress,
  UNREAD_CHATS_SHOWN,
} from "@pe/agent-contracts";
import { buildRuns, chatReplies, type NoticeSources } from "../src/runs.ts";
import { createShellState } from "../src/shell-state.ts";
import { READING_MAX_FRAME_BYTES } from "../../../packages/agent-contracts/src/reading.ts";
import { Effect, Schema } from "effect";
import { gatewayExecutor } from "../src/gateway-actions.ts";
import { detachedBridge, testJournal } from "./effect-test.ts";
import { approvedPea } from "./callers.ts";
import type { PictureCaptures } from "../src/captures-route.ts";
import { z } from "zod";

const NOW = Date.parse("2026-11-10T12:00:00Z");
const at = "2026-11-10T11:59:00.000Z";
const thread = (ref: string, phase: SessionRow["phase"]) =>
  Schema.decodeUnknownSync(SessionRow)({
    ref,
    root: ref,
    title: `thread ${ref}`,
    kind: "thread",
    phase,
    updatedAt: at,
    archived: false,
    pinned: false,
    shelf: "active",
    autoSettle: true,
  });
const view = (row: SessionRow, reason?: string, reply?: string) => {
  const run = { thread: row.ref, turn: "u1" };
  return Schema.decodeUnknownSync(SessionView)({
    ref: row.ref,
    title: row.title,
    environment: "fixture-env",
    lineage: { root: row.ref },
    model: {
      lane: { kind: "legacy", id: LaneId.make("codex"), engine: "codex" },
      model: "fixture",
    },
    runs: [
      {
        ref: run,
        ordinal: 1,
        phase: row.phase,
        ...(reason ? { reason } : {}),
        ...(row.phase === "running" ? {} : { endedAt: at }),
      },
    ],
    delivery: { busy: false },
    children: [],
    background: [],
    queued: [],
    items: reply ? [{ kind: "assistant", ref: "reply", run, text: reply, streaming: false }] : [],
  });
};
const receipt = (
  id: string,
  state: "failed" | "unknown" | "succeeded",
  revision = 1,
  error?: string,
) => ({
  revision,
  action: actionReceiptSchema.parse({
    id,
    key: "revit.pipes.resize",
    state,
    caller: { kind: "pea", context: "notice", thread: "t1" },
    startedAt: at,
    basis: null,
    target: { kind: "host" },
    input: {},
    steps: [],
    prepared: { state: "ready", value: null },
    recovery: [],
    ...(state === "succeeded"
      ? { result: null }
      : { error: error ?? "Outcome unknown", status: 503 }),
  }),
});
const none: NoticeSources = { threads: [], receipts: [], works: [], machine: null };

test.each([false, true])(
  "a succeeded script's held result is one notice (structured: %s)",
  async (structured) => {
    const journal = testJournal();
    const id = structured ? "script-held-structured" : "script-held-legacy";
    const caller = approvedPea(id);
    if (caller.kind !== "pea") throw Error("fixture requires a Pea caller");
    const origin = { threadId: caller.thread, runId: caller.run?.turn ?? null };
    const result = {
      status: "Succeeded",
      held: "Held, not done: the person presses Save in Revit.",
      ...(structured && {
        heldDetails: {
          origin,
          documents: [
            { act: "overwrite-or-discard", documentKey: "project:file:c:/office.rvt" },
            { act: "synchronize", documentKey: null },
          ],
        },
      }),
    };
    const executor = gatewayExecutor(
      "scripting.execute",
      detachedBridge(),
      (_key, input) => {
        expect(input).toMatchObject({ caller: "Agent", holdOrigin: origin });
        return Effect.succeed(result);
      },
      {} as PictureCaptures,
    );
    journal.bindCommands({
      probe: async () => null,
      resolve: () => ({
        ...executor,
        definition: async () => ({
          says: "Run script",
          needs: "nothing",
          effect: "command",
          dirties: [],
          input: z.record(z.string(), z.unknown()),
        }),
        bind: async () => ({ effects: [], prepare: async () => ({ kind: "host-leaf" }) }),
      }),
    });
    await journal.invoke(
      {
        id,
        key: "scripting.execute",
        target: { kind: "host" },
        input: { scriptContent: "doc.Save();", holdOrigin: { threadId: "spoofed" } },
      },
      { caller, basis: null },
    );
    const action = await journal.wait(id);
    expect(action).toMatchObject({ state: "succeeded", result });
    const now = Date.parse(action.startedAt);
    const rows = buildRuns({ ...none, receipts: [{ revision: 1, action }] }, now);
    expect(rows).toMatchObject([
      {
        key: `action:${id}`,
        group: "waits",
        verb: "held",
        says: result.held,
        url: structured ? routeAddress("chat").link({}, { thread: origin.threadId }) : null,
      },
    ]);
    expect(rows).toHaveLength(1);
    expect(action.state).toBe("succeeded");
    expect(action.recovery).toEqual([]);
    expect(action.steps).toMatchObject([{ state: "succeeded" }]);
    expect(action.refusal).toBeUndefined();
    if (action.state !== "succeeded") throw Error("script did not settle");
    expect(
      buildRuns(
        { ...none, receipts: [{ revision: 2, action: { ...action, result: { held: null } } }] },
        now,
      ),
    ).toEqual([]);
  },
);

test("a retained guard refusal carries the guard's identity through to its one notice", () => {
  const origin = { threadId: "origin", runId: "turn-7" };
  const identity = { documentKey: "project:file:c:/blocked.rvt", origin };
  const action = actionReceiptSchema.parse(
    persistedActionReceiptSchema.parse({
      ...receipt("guard-held", "failed").action,
      key: "instances.restart",
      target: { kind: "document", key: fixtureDocumentKey("s/other-document") },
      notDispatched: true,
      refusal: { kind: "held", act: "overwrite-or-discard", message: "Held, not done", identity },
    }),
  );
  expect(action.refusal).toMatchObject({ identity });
  const rows = buildRuns({ ...none, receipts: [{ revision: 1, action }] }, NOW);
  expect(rows).toMatchObject([
    { verb: "held", url: routeAddress("chat").link({}, { thread: origin.threadId }) },
  ]);
});

test.each(["stale", "invalid"] as const)(
  "a %s tier-write refusal keeps its outcome verb in Failed",
  (kind) => {
    const action = actionReceiptSchema.parse({
      id: `tier-${kind}`,
      key: "settings.tiers.write",
      state: "failed",
      caller: { kind: "human", via: "local" },
      startedAt: at,
      basis: null,
      target: { kind: "host" },
      input: {},
      steps: [],
      prepared: { state: "unprepared" },
      recovery: [],
      error: "The setting changed since it was read.",
      status: 409,
      notDispatched: true,
      refusal: kind === "stale" ? { kind, consumed: [] } : { kind },
    });
    const [row] = buildRuns({ ...none, receipts: [{ revision: 1, action }] }, NOW);
    expect(row).toMatchObject({ group: "failed", verb: kind === "stale" ? "stale" : "refused" });
  },
);

test("every source speaks in its own words, grouped waits, working, interrupted, failed, unread", () => {
  const cut = thread("cut", "interrupted");
  const died = thread("died", "failed");
  const done = thread("done", "completed");
  const views = new Map([
    [cut.ref, view(cut, "The host restarted during this turn.")],
    [died.ref, view(died, "The run failed.")],
    [done.ref, view(done, undefined, "Resized 41 of 43.")],
  ]);
  const threads = [thread("run", "running"), cut, died, done];
  const rows = buildRuns(
    {
      ...none,
      threads,
      views,
      receipts: [
        receipt("a1", "failed", 3, "Revit never answered"),
        receipt("a2", "unknown"),
        receipt("a3", "succeeded"),
      ],
    },
    NOW,
  );
  const by = Object.fromEntries(rows.map((row) => [row.key, row]));
  expect(rows.map((row) => row.group).sort()).toEqual([
    "failed",
    "failed",
    "interrupted",
    "unread",
    "waits",
    "working",
  ]);
  // One row per chat, keyed by the chat; the run it describes is its own field.
  expect(by["thread:cut"]).toMatchObject({
    act: { kind: "resume", threadId: "cut" },
  });
  expect(by["thread:died"]).toMatchObject({
    verb: "failed",
    says: "The run failed",
  });
  expect(by["thread:done"]).toMatchObject({
    verb: "done",
    says: "Resized 41 of 43.",
    act: { kind: "reply", threadId: "done" },
    // Its notice is the chat's unread reply below, so the row itself never pops.
    delivery: "quiet",
  });
  // Only a completed run with Pea's words carries a reply; a chat the host has no view of is in the
  // roster with no runs, so it keeps what it had.
  const ended = { id: "u1", ordinal: 1, reply: null };
  expect(chatReplies(threads, views)).toEqual([
    { threadId: "run", what: "thread run", url: "/pea?thread=run", runs: null },
    { threadId: "cut", what: "thread cut", url: "/pea?thread=cut", runs: [ended] },
    { threadId: "died", what: "thread died", url: "/pea?thread=died", runs: [ended] },
    {
      threadId: "done",
      what: "thread done",
      url: "/pea?thread=done",
      runs: [{ ...ended, reply: { at: Date.parse(at), says: "Resized 41 of 43." } }],
    },
  ]);
  expect(by["action:a1"]).toMatchObject({ group: "failed", revision: 3, where: "Pea" });
  expect(by["action:a2"]).toMatchObject({ group: "waits", verb: "unknown" });
  expect(by["action:a3"]).toBeUndefined();
  // Every row is the contract's.
  registerRowSchema.array().parse(rows);
});

// Reviews (31aa3915, bb09bfa2): whole reply texts, then thousands of unread replies, outgrew one
// reading frame. The reply part of the Runs reading carries one bounded opening per unread chat,
// for the most recent `UNREAD_CHATS_SHOWN` chats, and the count of all of them. This bounds that
// part only: the activity rows beside it are one per chat and unbounded (ledger, Owed).
test("the reply part of the reading for 5,000 unread chats stays well inside one frame", () => {
  const text = "Resized the riser and rechecked every branch. ".repeat(40);
  const threads = Array.from({ length: 5_000 }, (_, i) => thread(`t${i}`, "completed"));
  const views = new Map(threads.map((row) => [row.ref, view(row, undefined, text)] as const));
  const chats = chatReplies(threads, views);
  const shell = createShellState({
    incarnation: 1,
    initial: { places: { places: [] }, seen: {}, replies: {}, selected: null, lineage: {} },
    persist() {},
  });
  const project = (seen: typeof chats) =>
    shell.project({ rows: [], directory: [], delivery: { tray: false, looking: [] }, chats: seen });
  project(chats.map((chat) => ({ ...chat, runs: [] })));
  project(chats);
  const reading = shell.read().Runs;
  const { replies, unreadChats } = (
    reading.outcome as { value: { replies: { says: string | null }[]; unreadChats: number } }
  ).value;
  const part = Buffer.byteLength(JSON.stringify({ replies, unreadChats }));
  expect(unreadChats).toBe(5_000);
  expect(replies).toHaveLength(UNREAD_CHATS_SHOWN);
  for (const { says } of replies) {
    expect(says!.length).toBeLessThanOrEqual(280);
    expect(says).toMatch(/\S…$/);
    expect(text.startsWith(says!.slice(0, -1))).toBe(true);
  }
  expect(part).toBeLessThan(READING_MAX_FRAME_BYTES / 8);
});

// Review (7f7a2c3b): a completed run with none of Pea's words was an unread reply with nothing to say.
test("a completed run with none of Pea's words is not a reply", () => {
  const silent = thread("silent", "completed");
  expect(chatReplies([silent], new Map([[silent.ref, view(silent)]]))).toEqual([
    {
      threadId: "silent",
      what: "thread silent",
      url: "/pea?thread=silent",
      runs: [{ id: "u1", ordinal: 1, reply: null }],
    },
  ]);
});

test("a held model act is one row that waits on the person, in held words", () => {
  const refusal = held(
    "overwrite-or-discard",
    "project document 'Office'",
    "The person presses Save in Revit.",
    { documentKey: null, origin: null },
  );
  const door = (id: string, startedAt: string) => ({
    revision: 4,
    action: actionReceiptSchema.parse({
      basis: null,
      target: { kind: "host" },
      input: {},
      steps: [],
      prepared: { state: "unprepared" },
      recovery: [],
      id,
      key: "instances.save",
      state: "failed",
      error: refusal.message,
      status: 409,
      notDispatched: true,
      caller: { kind: "pea", context: "notice", thread: "t1" },
      startedAt,
      refusal,
    }),
  });
  const rows = buildRuns(
    { ...none, receipts: [door("h1", at), door("old", "2026-11-09T11:00:00.000Z")] },
    NOW,
  );
  expect(rows.map((row) => [row.key, row.group, row.verb])).toEqual([
    ["action:h1", "waits", "held"],
  ]);
  expect(rows[0]!.says).toMatch(/^Held, not done/);
  // Held is never worded as the person saying no.
  for (const row of rows) expect(row.says).not.toMatch(/refus|reject|declin|denied/i);
  expect(rows[0]!.act).toBeNull();
  registerRowSchema.array().parse(rows);
});

afterEach(() => vi.useRealTimers());

test("revisions are the sources' own: a restarted host builds the same revisions", () => {
  const sources = {
    ...none,
    threads: [thread("t", "running")],
    receipts: [receipt("a", "failed", 5, "x")],
  };
  const first = buildRuns(sources, NOW);
  expect(buildRuns(sources, NOW + 1).map((row) => row.revision)).toEqual(
    first.map((row) => row.revision),
  );
  expect(first.map((row) => row.revision)).toEqual([Date.parse(at), 5]);
});

test("Run attribution and thread identity come from the receipt, along with its revision", () => {
  const action = receipt("misleading", "failed", 37).action;
  const caller = { kind: "external-mcp", context: "mcp-context", label: "Pea" } as const;
  const rows = buildRuns(
    {
      ...none,
      receipts: [
        { revision: 37, action: { ...action, caller } },
        { revision: 38, action: { ...action, id: "for-thread" } },
      ],
    },
    NOW,
  );
  expect(rows).toEqual([
    expect.objectContaining({
      key: "action:misleading",
      where: "Pea",
      author: caller,
      threadId: null,
      revision: 37,
    }),
    expect.objectContaining({
      key: "action:for-thread",
      author: action.caller,
      threadId: "t1",
      revision: 38,
    }),
  ]);
});
