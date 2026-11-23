/**
 * The one notice feed (ADR 0035 rule 7) over the host's own stores: the rows and their words, the
 * revisions people's followers key on, and the Reading that serves them. The receipt-to-card
 * projection this file used to test is deleted; receipts reach a person as feed rows.
 */
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  harnessEventSchema,
  actionReceiptSchema,
  held,
  noticeFeedSchema,
  persistedActionReceiptSchema,
  routeAddress,
  type HarnessEvent,
  type NoticeFeed,
  type ReadingFrame,
} from "@pe/agent-contracts";
import { createNoticeFeed, noticeRows, type NoticeSources } from "../src/notice-feed.ts";
import { Effect } from "effect";
import { gatewayExecutor } from "../src/gateway-actions.ts";
import { detachedBridge, testJournal } from "./effect-test.ts";
import { approvedPea } from "./callers.ts";
import type { PictureCaptures } from "../src/captures-route.ts";
import { z } from "zod";

const NOW = Date.parse("2026-11-10T12:00:00Z");
const at = "2026-11-10T11:59:00.000Z";
const events = (...raw: object[]): HarnessEvent[] =>
  raw.map((e, i) => harnessEventSchema.parse({ seq: i + 1, at, turnId: "u1", ...e }));
/** Only the summary fields the feed reads; the thread store's summary carries more. */
const thread = (
  id: string,
  activity: { state: "idle" | "running" | "waiting" | "failed"; message?: string },
  log: HarnessEvent[] = [],
  readSeq = log.length,
) =>
  ({
    id,
    title: `thread ${id}`,
    providerName: "Claude",
    updatedAt: at,
    lastSeq: log.length,
    activity: { pending: 0, lastSeq: log.length, message: null, ...activity },
    lifecycle: { status: "active", explicitUnread: false, readSeq },
    events: log,
  }) as unknown as NoticeSources["threads"][number];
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
const none: NoticeSources = { threads: [], receipts: [], works: [], machine: null, stored: [] };

test.each(["running", "succeeded", "failed"] as const)(
  "a person's pinned Page %s receipt names the Page and pinner in its notice",
  (state) => {
    const lifetime = { session: "S1", openId: "A" };
    const succeeded = receipt("pin", "succeeded").action;
    if (succeeded.state !== "succeeded") throw Error("fixture did not succeed");
    const { result: _result, ...base } = succeeded;
    const action = actionReceiptSchema.parse({
      ...base,
      state,
      caller: { kind: "page", page: "page:@pages/todo" },
      basis: { kind: "person-pin", page: "page:@pages/todo", boundBy: "human", lifetime },
      target: { kind: "document", ref: lifetime },
      ...(state === "succeeded" ? { result: null } : {}),
      ...(state === "failed" ? { error: "Write failed", status: 500 } : {}),
    });
    expect(action.basis).toMatchObject({
      kind: "person-pin",
      page: "page:@pages/todo",
      boundBy: "human",
      lifetime,
    });
    const rows = noticeRows({ ...none, receipts: [{ revision: 1, action }] }, NOW);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      where: "Page page:@pages/todo, as the person who pinned it",
      verb: state,
    });
  },
);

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
    const rows = noticeRows({ ...none, receipts: [{ revision: 1, action }] }, now);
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
      noticeRows(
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
      target: { kind: "document", ref: { session: "s", openId: "other-document" } },
      notDispatched: true,
      refusal: { kind: "held", act: "overwrite-or-discard", message: "Held, not done", identity },
    }),
  );
  expect(action.refusal).toMatchObject({ identity });
  const rows = noticeRows({ ...none, receipts: [{ revision: 1, action }] }, NOW);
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
    const [row] = noticeRows({ ...none, receipts: [{ revision: 1, action }] }, NOW);
    expect(row).toMatchObject({ group: "failed", verb: kind === "stale" ? "stale" : "refused" });
  },
);

test("every source speaks in its own words, grouped waits, working, interrupted, failed, unread", () => {
  const rows = noticeRows(
    {
      ...none,
      threads: [
        thread(
          "q",
          { state: "waiting" },
          events({
            kind: "question_request",
            requestId: "q1",
            message: "Which level?",
            requestedSchema: { type: "object" },
          }),
        ),
        thread("run", { state: "running" }, events({ kind: "prompt", text: "go" })),
        thread(
          "cut",
          { state: "failed", message: "host restarted during this turn" },
          events({ kind: "prompt", text: "go" }),
        ),
        thread(
          "died",
          { state: "failed", message: "The claude harness exited (code 3)." },
          events(
            { kind: "prompt", text: "go" },
            {
              kind: "error",
              message: "The claude harness exited (code 3).",
              failure: {
                kind: "other",
                message: "The claude harness exited (code 3).",
                raw: "[session/create] durationMs=79",
              },
            },
          ),
        ),
        thread(
          "done",
          { state: "idle" },
          events(
            { kind: "prompt", text: "resize" },
            {
              kind: "update",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Resized 41 of 43." },
              },
            },
            { kind: "turn_end", stopReason: "end_turn" },
          ),
          0,
        ),
      ],
      receipts: [
        receipt("a1", "failed", 3, "Revit never answered"),
        receipt("a2", "unknown"),
        receipt("a3", "succeeded"),
      ],
    },
    NOW,
  );
  const by = Object.fromEntries(rows.map((row) => [row.key, row]));
  expect(rows.map((row) => row.group)).toEqual([
    "waits",
    "waits",
    "working",
    "interrupted",
    "failed",
    "failed",
    "unread",
  ]);
  expect(by["thread:q"]).toMatchObject({
    verb: "asks",
    says: "Which level?",
    act: { kind: "question", requestId: "q1", requestedSchema: { type: "object" } },
  });
  expect(by["thread:cut"]?.act).toEqual({ kind: "resume", threadId: "cut" });
  // A harness death says one sentence; its stderr is the detail to copy.
  expect(by["thread:died"]).toMatchObject({
    verb: "failed",
    detail: "[session/create] durationMs=79",
  });
  expect(by["thread:done"]).toMatchObject({
    verb: "done",
    says: "Resized 41 of 43.",
    act: { kind: "reply", threadId: "done" },
  });
  expect(by["action:a1"]).toMatchObject({ group: "failed", revision: 3, where: "Pea" });
  expect(by["action:a2"]).toMatchObject({ group: "waits", verb: "unknown" });
  expect(by["action:a3"]).toBeUndefined();
  // Every row is the contract's.
  noticeFeedSchema.parse({ id: 0, tray: false, rows });
});

test("an answered ask is no longer one: the waiting thread asks in its own message", () => {
  const [row] = noticeRows(
    {
      ...none,
      threads: [
        thread(
          "t",
          { state: "waiting", message: "Waiting on a tool" },
          events(
            {
              kind: "question_request",
              requestId: "q1",
              message: "Which level?",
              requestedSchema: {},
            },
            { kind: "question_resolved", requestId: "q1", by: "user", action: "decline" },
          ),
        ),
      ],
    },
    NOW,
  );
  expect(row).toMatchObject({ verb: "asks", says: "Waiting on a tool" });
  expect(row?.act).toBeUndefined();
});

test("a held model act is one row that waits on the person, in held words", () => {
  const refusal = held(
    "overwrite-or-discard",
    "project document 'Office'",
    "The person presses Save in Revit.",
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
  const rows = noticeRows(
    { ...none, receipts: [door("h1", at), door("old", "2026-11-09T11:00:00.000Z")] },
    NOW,
  );
  expect(rows.map((row) => [row.key, row.group, row.verb])).toEqual([
    ["action:h1", "waits", "held"],
  ]);
  expect(rows[0]!.says).toMatch(/^Held, not done/);
  // Held is never worded as the person saying no.
  for (const row of rows) expect(row.says).not.toMatch(/refus|reject|declin|denied/i);
  expect(rows[0]!.act).toBeUndefined();
  noticeFeedSchema.parse({ id: 0, tray: false, rows });
});

test("a direct send is an unread notice naming its file and destination", () => {
  const rows = noticeRows(
    {
      ...none,
      stored: [
        {
          class: "sent",
          place: "LlamaCloud",
          path: "spec.pdf",
          sha256: "a".repeat(64),
          reason: "Sent spec.pdf to LlamaCloud (1-5).",
          at,
        },
      ],
    },
    NOW,
  );
  expect(rows).toMatchObject([
    { group: "unread", verb: "sent", what: "spec.pdf", where: "LlamaCloud" },
  ]);
  expect(rows[0]!.act).toBeUndefined();
  noticeFeedSchema.parse({ id: 0, tray: false, rows });
});

afterEach(() => vi.useRealTimers());

function reading(sources: () => NoticeSources) {
  let changed: (() => void) | undefined;
  let subscriptions = 0;
  const feed = createNoticeFeed({
    build: () => ({ id: 41, rows: noticeRows(sources(), NOW) }),
    subscribe: (fire) => {
      subscriptions++;
      changed = fire;
      return () => (changed = undefined);
    },
  });
  const follow = (as?: "tray") => {
    const frames: ReadingFrame[] = [];
    const release = feed.observe({ kind: "notices", ...(as ? { as } : {}) }, (f) =>
      frames.push(f),
    )!;
    const feeds = () => frames.map((f) => (f as { value: NoticeFeed }).value);
    return { frames, feeds, release };
  };
  return {
    feed,
    follow,
    change: () => changed?.(),
    watching: () => changed !== undefined,
    subscriptions: () => subscriptions,
  };
}

test("a burst of source changes is one frame; a rebuild that changes nothing sends none", () => {
  vi.useFakeTimers();
  let now = thread("t", { state: "running" }, events({ kind: "prompt", text: "go" }));
  const h = reading(() => ({ ...none, threads: [now] }));
  const web = h.follow();
  expect(web.feeds()).toHaveLength(1);
  expect(web.feeds()[0]).toMatchObject({
    id: 41,
    tray: false,
    rows: [{ key: "thread:t", group: "working", revision: 1 }],
  });
  // The turn ends: its events land, then the summary, then a receipt; one feed comes of them.
  now = thread(
    "t",
    { state: "idle" },
    events({ kind: "prompt", text: "go" }, { kind: "turn_end", stopReason: "end_turn" }),
    1,
  );
  h.change();
  h.change();
  h.change();
  vi.advanceTimersByTime(100);
  expect(web.feeds()).toHaveLength(2);
  expect(web.feeds()[1]?.rows[0]).toMatchObject({ group: "unread", revision: 2 });
  h.change();
  vi.advanceTimersByTime(100);
  expect(web.feeds()).toHaveLength(2);
  web.release();
  h.feed.close();
});

test("revisions are the sources' own: a restarted host builds the same revisions", () => {
  const sources = {
    ...none,
    threads: [thread("t", { state: "running" }, events({ kind: "prompt", text: "go" }))],
    receipts: [receipt("a", "failed", 5, "x")],
  };
  const first = reading(() => sources)
    .follow()
    .feeds()[0]!;
  const again = reading(() => sources)
    .follow()
    .feeds()[0]!;
  expect(again.rows.map((r) => r.revision)).toEqual(first.rows.map((r) => r.revision));
  expect(first.rows.map((r) => r.revision)).toEqual([1, 5]);
});

test("a tray follower says tray to everyone, and only its rows carry attended", () => {
  const h = reading(() => ({
    ...none,
    threads: [thread("t", { state: "running" }, events({ kind: "prompt", text: "go" }))],
  }));
  const web = h.follow();
  const tray = h.follow("tray");
  expect(web.feeds().at(-1)?.tray).toBe(true);
  h.feed.beat("tab-1", { thread: "t", visible: true, focused: true });
  expect(tray.feeds().at(-1)?.rows[0]?.attended).toBe(true);
  expect(web.feeds().at(-1)?.rows[0]?.attended).toBeUndefined();
  h.feed.beat("tab-1", { thread: "t", visible: false, focused: false });
  expect(tray.feeds().at(-1)?.rows[0]?.attended).toBeUndefined();
  tray.release();
  expect(web.feeds().at(-1)?.tray).toBe(false);
  web.release();
});

test("the sources are watched only while someone follows", () => {
  const h = reading(() => none);
  expect(h.watching()).toBe(false);
  const a = h.follow();
  const b = h.follow();
  expect(h.subscriptions()).toBe(1);
  a.release();
  expect(h.watching()).toBe(true);
  b.release();
  expect(h.watching()).toBe(false);
  expect(h.feed.observe({ kind: "threads" }, () => {})).toBeUndefined();
});
