import { mkdtemp, stateFixture } from "../../../tests/isolated-home/storage.ts";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Exit, Layer, Scope } from "effect";
import { expect, test } from "vite-plus/test";
import {
  actionReceiptSchema,
  persistedActionReceiptSchema,
  persistedReceiptSchema,
  READING_MAX_FRAME_BYTES,
  type ReadingRequest,
} from "@pe/agent-contracts";
import {
  CallRef,
  ItemRef,
  LaneId,
  PAGE_CARDS_PER_RUN,
  SessionRef,
  type PageCard,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import { resourceResponse } from "@pe/runtime/resource-stream";
import { observeEngine, readSessionItems, sessionCards } from "../src/engine/host.ts";
import type { SessionEnginePort } from "../src/engine/background.ts";
import { observePageCards, pageCardOf, type JournalCard } from "../src/page-cards.ts";
import { ActionJournalService } from "../src/receipt-services.ts";
import { settle } from "./effect-test.ts";

const sha = "a".repeat(64);
const input = { kind: "page", slug: "field-card", title: "Field card", html: "<!doctype html>" };
// Codex binds a call to its turn, Claude to its tool use; either way the row carries the run.
const codex = {
  kind: "pea",
  context: "c",
  thread: "t-codex",
  run: { thread: "t-codex", turn: "run-1" },
};
const claude = {
  kind: "pea",
  context: "c",
  thread: "t-claude",
  run: { thread: "t-claude", turn: "run-1" },
};
const row = (fields: object) =>
  actionReceiptSchema.parse({
    id: "row-1",
    key: "page.publish",
    caller: codex,
    startedAt: "2026-12-01T12:00:00Z",
    basis: null,
    target: { kind: "host" },
    input,
    steps: [],
    prepared: { state: "unprepared" },
    recovery: [],
    retirements: "none",
    state: "running",
    ...fields,
  });
const ready = { prepared: { state: "ready", value: null } };

test.each([
  ["running", {}, { state: "publishing" }],
  [
    "succeeded",
    {
      ...ready,
      state: "succeeded",
      result: {
        key: "page:@pages/field-card",
        capture: { sha256: sha, width: 1000, height: 700, data: "x" },
      },
    },
    { state: "published", capture: { sha256: sha, width: 1000, height: 700 } },
  ],
  [
    "a check refusal",
    {
      state: "failed",
      error: "Invalid inline JavaScript",
      status: 422,
      refusal: { kind: "domain", code: "page.check", message: "m" },
    },
    { state: "refused", phase: "check", detail: "Invalid inline JavaScript" },
  ],
  [
    "a preview refusal",
    {
      state: "failed",
      error: "Page capture failed: boom",
      status: 422,
      refusal: { kind: "domain", code: "page.capture", message: "m" },
    },
    { state: "refused", phase: "capture", detail: "Page capture failed: boom" },
  ],
  [
    "a stale file at dispatch",
    {
      ...ready,
      state: "failed",
      error: "changed",
      status: 409,
      notDispatched: true,
      refusal: { kind: "stale", consumed: [] },
    },
    { state: "conflict", reason: "changed", detail: "changed" },
  ],
  [
    "the save's compare-and-swap",
    {
      ...ready,
      state: "failed",
      error: "Page changed after submission",
      status: 409,
      refusal: { kind: "domain", code: "page.changed", message: "m" },
    },
    { state: "conflict", reason: "changed", detail: "Page changed after submission" },
  ],
  [
    "a second home claiming the name at the save",
    {
      ...ready,
      state: "failed",
      error: "Page 'field-card' is claimed by A and B",
      status: 409,
      refusal: { kind: "domain", code: "page.claimed", message: "m" },
    },
    { state: "conflict", reason: "claimed", detail: "Page 'field-card' is claimed by A and B" },
  ],
  [
    "a save refused for a reason the journal does not name",
    { ...ready, state: "failed", error: "no unique folder", status: 409 },
    { state: "conflict", reason: "other", detail: "no unique folder" },
  ],
  [
    "a save the journal saw fail",
    { ...ready, state: "failed", error: "EACCES", status: 500 },
    { state: "failed", detail: "EACCES" },
  ],
  [
    "an interrupted preparation",
    { state: "failed", error: "Preparation did not finish", status: 409, notDispatched: true },
    { state: "refused", detail: "Preparation did not finish" },
  ],
  [
    "a stop before the save",
    { state: "cancelled", error: "Stopped", status: 499, notDispatched: true },
    { state: "stopped" },
  ],
  [
    "an unknown write",
    { ...ready, state: "unknown", error: "no proven outcome", status: 503 },
    { state: "uncertain", detail: "no proven outcome" },
  ],
  [
    "an incomplete write",
    { ...ready, state: "incomplete", error: "partial", status: 500, result: null },
    { state: "uncertain", detail: "partial" },
  ],
])("%s says only what its journal row proves", (_name, fields, outcome) => {
  expect(pageCardOf(row(fields))?.outcome).toEqual(outcome);
});

test("a card comes only from a Page publish Pea made inside a run, from either provider", () => {
  expect(pageCardOf(row({ caller: codex }))?.run).toEqual({ thread: "t-codex", turn: "run-1" });
  expect(pageCardOf(row({ caller: claude }))?.run).toEqual({ thread: "t-claude", turn: "run-1" });
  expect(pageCardOf(row({ caller: { ...codex, run: undefined } }))).toBeUndefined();
  expect(pageCardOf(row({ caller: { kind: "human", via: "local" } }))).toBeUndefined();
  expect(pageCardOf(row({ key: "page.export" }))).toBeUndefined();
});

const session = SessionRef.make("t-codex");
const source = SessionRef.make("t-source");
const run = (turn: string, thread = session) => ({ thread, turn });
const tool = (ref: string, turn: string, name: string, thread = session) => ({
  kind: "tool" as const,
  ref: ItemRef.make(ref),
  run: run(turn, thread),
  call: CallRef.make(ref),
  name,
  title: name,
  phase: "done" as const,
});
const view = (
  phase: "running" | "completed",
  items: SessionView["items"] = [
    // A row a fork inherited keeps its source run.
    tool("inherited", "source-run", "pea.pe_do", source),
    // The engine withheld this call's output: the card does not need it.
    tool("publish", "run-1", "pea.pe_do"),
    tool("other", "run-1", "mcp__unrelated__pe_do"),
    tool("again", "run-2", "pea.pe_do"),
  ],
): SessionView => ({
  ref: session,
  title: "Pages",
  lineage: { root: session },
  model: { lane: { kind: "legacy", id: LaneId.make("codex"), engine: "codex" }, model: "fixture" },
  runs: [{ ref: run("run-1"), phase }],
  delivery: phase === "running" ? { busy: true, run: run("run-1") } : { busy: false },
  items,
  children: [],
  background: [],
  queued: [],
  environment: null,
});
const card = (
  id: string,
  turn: string,
  outcome: PageCard["outcome"],
  thread = session,
  title = "Field card",
): PageCard => ({ id, run: run(turn, thread), slug: "field-card", title, outcome });
const at = (revision: number, value: PageCard): JournalCard => ({ card: value, revision });
const published = {
  state: "published",
  capture: { sha256: sha, width: 1, height: 1 },
} as const;

/** The host's session reading, driven by a fake engine and a fake journal. */
function reader() {
  const request = { kind: "agent-session", session } satisfies ReadingRequest;
  const url = new URL("http://host/pe/resources");
  url.searchParams.set("keys", JSON.stringify([request]));
  const emit: {
    view?: (view: SessionView) => void;
    cards?: (cards: readonly JournalCard[]) => void;
  } = {};
  const observeSession: SessionEnginePort["observeSession"] = (_ref, listener) => {
    emit.view = (snapshot) => listener({ snapshot });
    return () => {};
  };
  const idle = () => () => {};
  const engine = { observeSession, observeRoster: idle, observeLanes: idle, observeCommands: idle };
  const stream = resourceResponse(
    new Request(url),
    (request, publish) =>
      observeEngine(engine, request, publish, (listener) => {
        emit.cards = listener;
        return () => {};
      }) ?? (() => {}),
  ).body!.getReader();
  let pending: ReturnType<typeof stream.read> | undefined;
  /** The next frame, and how many bytes it took on the wire. */
  const read = async () => {
    const next = await (pending ?? stream.read());
    pending = undefined;
    const frame: unknown = JSON.parse(new TextDecoder().decode(next.value).split("data: ")[1]!);
    return { frame, bytes: next.value!.byteLength };
  };
  /** Whether no frame arrives within a short wait. */
  const quiet = async () => {
    pending ??= stream.read();
    return Promise.race([pending.then(() => false), new Promise((r) => setTimeout(r, 50, true))]);
  };
  return { emit, read, quiet, stream };
}

test("the transcript carries its runs' cards, and a republish changes only its own run", async () => {
  const { emit, read, quiet, stream } = reader();
  try {
    // A fork's inherited publish, two in one turn, and one from a run this chat never shows.
    const shown = [
      at(2, card("forked", "source-run", published, source)),
      at(1, card("first", "run-1", { state: "publishing" })),
      at(2, card("second", "run-1", published)),
      at(2, card("elsewhere", "run-9", published)),
    ];
    emit.cards?.(shown);
    emit.view?.(view("running"));
    expect((await read()).frame).toMatchObject({
      kind: "snapshot",
      value: {
        pages: [
          { run: { turn: "source-run" }, revision: 2, cards: [{ id: "forked" }], more: 0 },
          {
            run: { turn: "run-1" },
            revision: 3,
            cards: [{ id: "first", outcome: { state: "publishing" } }, { id: "second" }],
            more: 0,
          },
        ],
      },
    });
    // The same Page published again in a later turn: that turn's cards, and nothing else.
    emit.cards?.([...shown, at(1, card("again", "run-2", published))]);
    expect((await read()).frame).toMatchObject({
      kind: "event",
      value: { kind: "pages", run: { turn: "run-2" }, revision: 1, cards: [{ id: "again" }] },
    });
    expect(await quiet()).toBe(true);
  } finally {
    await stream.cancel();
  }
});

test("a publish still open when its turn ends reads unconfirmed", async () => {
  const { emit, read, stream } = reader();
  try {
    emit.cards?.([at(1, card("first", "run-1", { state: "publishing" }))]);
    emit.view?.(view("running"));
    expect((await read()).frame).toMatchObject({
      value: { pages: [{ cards: [{ outcome: { state: "publishing" } }] }] },
    });
    emit.view?.(view("completed"));
    expect((await read()).frame).toMatchObject({
      value: { pages: [{ cards: [{ outcome: { state: "unconfirmed" } }] }] },
    });
  } finally {
    await stream.cancel();
  }
});

test("a 10,000-card chat reopens within one frame and sends one card's change alone", async () => {
  const runs = Array.from({ length: 10_000 }, (_, n) => `run-${n}`);
  const items = runs.map((turn) => tool(`t-${turn}`, turn, "pea.pe_do"));
  const cards = runs.map((turn) => at(1, card(turn, turn, published)));
  const { emit, read, stream } = reader();
  try {
    emit.cards?.(cards);
    emit.view?.(view("completed", items));
    const opened = await read();
    expect(opened.frame).toMatchObject({ kind: "snapshot" });
    expect(opened.bytes).toBeLessThanOrEqual(READING_MAX_FRAME_BYTES);
    const changed = cards.map((each) =>
      each.card.id === "run-4321"
        ? at(2, { ...each.card, outcome: { state: "failed", detail: "EACCES" } })
        : each,
    );
    const started = performance.now();
    emit.cards?.(changed);
    const update = await read();
    process.stderr.write(
      `10,000-card chat: reopen ${opened.bytes} B, one-card change ${update.bytes} B in ${Math.round(performance.now() - started)} ms\n`,
    );
    expect(update.frame).toMatchObject({
      kind: "event",
      value: { kind: "pages", run: { turn: "run-4321" }, revision: 2, cards: [{ id: "run-4321" }] },
    });
    expect(update.bytes).toBeLessThan(1_024);
    // Older messages bring their own runs' cards, and only those.
    const all = view("completed", items);
    const older = readSessionItems(all, "t-run-5000", sessionCards(all, cards));
    expect(older.items.at(-1)?.ref).toBe("t-run-4999");
    expect(older.pages.map(({ run }) => run.turn)).toEqual(older.items.map(({ run }) => run?.turn));
  } finally {
    await stream.cancel();
  }
});

test("one reply with 10,000 long-title publications opens, pages and changes within one frame", async () => {
  const title = "A long Page title ".repeat(20);
  const cards = Array.from({ length: 10_000 }, (_, n) =>
    at(1, card(`p-${n}`, "run-1", published, session, `${title}${n}`)),
  );
  const items = [tool("asked", "run-1", "pea.pe_do"), tool("after", "run-2", "pea.pe_do")];
  const { emit, read, stream } = reader();
  try {
    emit.cards?.(cards);
    emit.view?.(view("completed", items));
    const opened = await read();
    expect(opened.bytes).toBeLessThanOrEqual(READING_MAX_FRAME_BYTES);
    expect(opened.frame).toMatchObject({
      kind: "snapshot",
      value: {
        olderItems: 0,
        items: [{ ref: "asked" }, { ref: "after" }],
        pages: [{ run: { turn: "run-1" }, more: 10_000 - PAGE_CARDS_PER_RUN }],
      },
    });
    // The page that admits one item whatever its size still bounds that item's run.
    const older = readSessionItems(
      view("completed", items),
      "after",
      sessionCards(view("completed", items), cards),
    );
    expect(older.pages).toMatchObject([{ more: 10_000 - PAGE_CARDS_PER_RUN }]);
    expect(older.pages[0]?.cards).toHaveLength(PAGE_CARDS_PER_RUN);
    expect(JSON.stringify(older).length).toBeLessThan(READING_MAX_FRAME_BYTES);
    // A change to one of the shown cards is one event, not a gap.
    emit.cards?.(
      cards.map((each, n) =>
        n === 5 ? at(2, { ...each.card, outcome: { state: "failed", detail: "EACCES" } }) : each,
      ),
    );
    const update = await read();
    expect(update.frame).toMatchObject({
      kind: "event",
      value: { kind: "pages", revision: 10_001 },
    });
    expect(update.bytes).toBeLessThan(READING_MAX_FRAME_BYTES);
  } finally {
    await stream.cancel();
  }
});

/** A host journal loaded from a file holding these rows, as a restarted host reads it. */
async function journalOf(rows: object[]) {
  const dir = await mkdtemp(join(tmpdir(), "pe-page-cards-"));
  const uuid = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const lines = [JSON.stringify({ version: 8 })];
  rows.forEach((fields, index) => {
    const value = persistedActionReceiptSchema.parse({
      key: "page.publish",
      caller: codex,
      startedAt: `2026-12-01T12:00:00Z`,
      basis: null,
      target: { kind: "host" },
      input,
      recovery: [],
      retirements: "none",
      effects: [],
      consumes: [],
      ...fields,
    });
    lines.push(
      JSON.stringify({ mapping: [JSON.stringify(["action", value.id]), uuid(index * 3 + 1)] }),
      JSON.stringify({
        mapping: [JSON.stringify(["action-request", value.id]), uuid(index * 3 + 2)],
      }),
      JSON.stringify({
        receipt: persistedReceiptSchema.parse({
          schema: 1,
          id: uuid(index * 3 + 3),
          revision: 1,
          at: value.startedAt,
          stamp: null,
          join: { actionId: uuid(index * 3 + 1), requestId: uuid(index * 3 + 2) },
          body: { kind: "action", value },
        }),
      }),
    );
  });
  await writeFile(join(dir, "partition-operations.json"), lines.join("\n") + "\n");
  const scope = Scope.makeUnsafe();
  const journal = Context.get(
    await settle(Layer.buildWithScope(ActionJournalService.live(null, stateFixture(dir)), scope)),
    ActionJournalService,
  );
  return { journal, close: () => settle(Scope.close(scope, Exit.void)) };
}
const cardsOnce = (journal: Parameters<typeof observePageCards>[0], count: number) =>
  new Promise<readonly JournalCard[]>((resolve) => {
    const release = observePageCards(journal)((next) => {
      if (next.length === count) {
        release();
        resolve(next);
      }
    });
  });

test("after a restart the journal on disk gives each open publish its true reading", async () => {
  const { journal, close } = await journalOf([
    // The host stopped while this one was still checking or capturing.
    { id: "capturing", state: "running", prepared: { state: "unprepared" }, steps: [] },
    // And this one inside its write.
    {
      id: "saving",
      state: "running",
      prepared: { state: "ready", value: null },
      steps: [{ id: "s1", key: "page.publish", kind: "publication", input: {}, state: "running" }],
    },
  ]);
  const cards = await cardsOnce(journal, 2);
  expect(cards.map(({ card }) => [card.id, card.outcome.state])).toEqual([
    ["capturing", "refused"],
    ["saving", "uncertain"],
  ]);
  await close();
});

test("cards keep journal order, not clock order, and read past capture bytes", async () => {
  // 32 publications carrying 24 MiB of capture data, written with clocks running backwards.
  const data = "x".repeat((24 * 1024 * 1024) / 32);
  const { journal, close } = await journalOf(
    Array.from({ length: 32 }, (_, n) => ({
      id: `p-${n}`,
      startedAt: `2026-12-01T12:00:${String(59 - n).padStart(2, "0")}Z`,
      state: "succeeded",
      prepared: { state: "ready", value: null },
      steps: [],
      result: {
        key: "page:@pages/field-card",
        capture: { sha256: sha, width: 1, height: 1, data },
      },
    })),
  );
  await cardsOnce(journal, 32);
  const started = performance.now();
  const cards = await cardsOnce(journal, 32);
  const took = performance.now() - started;
  process.stderr.write(`32 publications with 24 MiB of captures: cards in ${took.toFixed(1)} ms\n`);
  expect(cards.map(({ card }) => card.id)).toEqual(Array.from({ length: 32 }, (_, n) => `p-${n}`));
  expect(JSON.stringify(cards)).not.toContain(data.slice(0, 64));
  await close();
});
