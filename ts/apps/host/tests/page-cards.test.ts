import { mkdtemp, stateFixture } from "../../../tests/isolated-home/storage.ts";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Exit, Layer, Schema, Scope } from "effect";
import { expect, test, vi } from "vite-plus/test";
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
  PageRun,
  SessionPagesUpdate,
  SessionRef,
  SessionView,
  type PageCard,
} from "@pe/agent-contracts/pea-session";
import { resourceResponse } from "@pe/runtime/resource-stream";
import {
  observeEngine,
  readSessionItems,
  readSessionPage,
  sessionCards,
} from "../src/engine/host.ts";
import { InvalidRead } from "@pe/host-internal/read-errors";
import type { SessionEnginePort } from "../src/engine/background.ts";
import { observePageCards, pageCardOf, type PageCardSource } from "../src/page-cards.ts";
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
const published = {
  state: "published",
  capture: { sha256: sha, width: 1, height: 1 },
} as const;

/** The host's session reading, driven by a fake engine and a fake journal or a real one. */
function reader(source?: PageCardSource) {
  const request = { kind: "agent-session", session } satisfies ReadingRequest;
  const url = new URL("http://host/pe/resources");
  url.searchParams.set("keys", JSON.stringify([request]));
  const emit: {
    view?: (view: SessionView) => void;
    cards?: (cards: readonly PageCard[]) => void;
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
      observeEngine(
        engine,
        request,
        publish,
        source ??
          ((listener) => {
            emit.cards = listener;
            return () => {};
          }),
      ) ?? (() => {}),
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
const pageEvent = Schema.decodeUnknownSync(Schema.Struct({ value: SessionPagesUpdate }));
const pageSnapshot = Schema.decodeUnknownSync(
  Schema.Struct({ value: Schema.Struct({ pages: Schema.Array(PageRun) }) }),
);

test("the transcript carries its runs' cards, and a republish changes only its own run", async () => {
  const { emit, read, quiet, stream } = reader();
  try {
    // A fork's inherited publish, two in one turn, and one from a run this chat never shows.
    const shown = [
      card("forked", "source-run", published, source),
      card("first", "run-1", { state: "publishing" }),
      card("second", "run-1", published),
      card("elsewhere", "run-9", published),
    ];
    emit.cards?.(shown);
    emit.view?.(view("running"));
    const opened = await read();
    expect(opened.frame).toMatchObject({
      kind: "snapshot",
      value: {
        pages: [
          { run: { turn: "source-run" }, cards: [{ id: "forked" }], more: 0 },
          {
            run: { turn: "run-1" },
            cards: [{ id: "first", outcome: { state: "publishing" } }, { id: "second" }],
            more: 0,
          },
        ],
      },
    });
    // The same Page published again in a later turn: that turn's cards, and nothing else.
    emit.cards?.([...shown, card("again", "run-2", published)]);
    const update = await read();
    expect(update.frame).toMatchObject({
      kind: "event",
      value: { kind: "pages", run: { turn: "run-2" }, cards: [{ id: "again" }] },
    });
    // Stamped by this host start, later than the snapshot.
    const before = pageSnapshot(opened.frame).value.pages[0]!.stamp;
    const after = pageEvent(update.frame).value.stamp;
    expect(after.epoch).toBe(before.epoch);
    expect(after.seq).toBeGreaterThan(before.seq);
    expect(await quiet()).toBe(true);
  } finally {
    await stream.cancel();
  }
});

test("a run that loses its last card is sent empty, and a row that moves updates both runs", async () => {
  const { emit, read, stream } = reader();
  try {
    const moved = card("moved", "run-1", published);
    emit.cards?.([moved]);
    emit.view?.(view("completed"));
    expect((await read()).frame).toMatchObject({
      value: { pages: [{ cards: [{ id: "moved" }] }] },
    });
    // The row now belongs to another run: the run it left is emptied, the run it joined shows it.
    emit.cards?.([{ ...moved, run: run("run-2") }]);
    const updates = [(await read()).frame, (await read()).frame];
    expect(updates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          value: expect.objectContaining({ run: run("run-1"), cards: [], more: 0 }),
        }),
        expect.objectContaining({
          value: expect.objectContaining({ run: run("run-2"), cards: [expect.anything()] }),
        }),
      ]),
    );
    // And when the last card leaves the journal, its run is cleared.
    emit.cards?.([]);
    expect((await read()).frame).toMatchObject({
      value: { kind: "pages", run: { turn: "run-2" }, cards: [], more: 0 },
    });
  } finally {
    await stream.cancel();
  }
});

test("a publish still open when its turn ends reads unconfirmed", async () => {
  const { emit, read, stream } = reader();
  try {
    emit.cards?.([card("first", "run-1", { state: "publishing" })]);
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
  const cards = runs.map((turn) => card(turn, turn, published));
  const { emit, read, stream } = reader();
  try {
    emit.cards?.(cards);
    emit.view?.(view("completed", items));
    const opened = await read();
    expect(opened.frame).toMatchObject({ kind: "snapshot" });
    expect(opened.bytes).toBeLessThanOrEqual(READING_MAX_FRAME_BYTES);
    const changed = cards.map((each) =>
      each.id === "run-4321"
        ? { ...each, outcome: { state: "failed", detail: "EACCES" } as const }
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
      value: { kind: "pages", run: { turn: "run-4321" }, cards: [{ id: "run-4321" }] },
    });
    expect(update.bytes).toBeLessThan(1_024);
    // Earlier messages bring their own runs' cards, and only those.
    const all = view("completed", items);
    const older = readSessionItems(all, "t-run-5000", sessionCards(all, cards));
    expect(older.items.at(-1)?.ref).toBe("t-run-4999");
    expect(older.pages.map(({ run }) => run.turn)).toEqual(older.items.map(({ run }) => run?.turn));
  } finally {
    await stream.cancel();
  }
});

test("one reply with 10,000 long-title publications shows its newest 20 and counts the rest", async () => {
  const title = "A long Page title ".repeat(20);
  const cards = Array.from({ length: 10_000 }, (_, n) =>
    card(`p-${n}`, "run-1", published, session, `${title}${n}`),
  );
  const newest = Array.from({ length: PAGE_CARDS_PER_RUN }, (_, n) => ({
    id: `p-${10_000 - PAGE_CARDS_PER_RUN + n}`,
  }));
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
        pages: [{ run: { turn: "run-1" }, cards: newest, more: 10_000 - PAGE_CARDS_PER_RUN }],
      },
    });
    // The page that admits one item whatever its size still bounds that item's run.
    const older = readSessionItems(
      view("completed", items),
      "after",
      sessionCards(view("completed", items), cards),
    );
    expect(older.pages).toMatchObject([{ cards: newest, more: 10_000 - PAGE_CARDS_PER_RUN }]);
    expect(JSON.stringify(older).length).toBeLessThan(READING_MAX_FRAME_BYTES);
    // A retry's final outcome is among the shown: one event, not a gap.
    emit.cards?.(
      cards.map((each, n) =>
        n === 9_999 ? { ...each, outcome: { state: "failed", detail: "EACCES" } as const } : each,
      ),
    );
    const update = await read();
    expect(update.frame).toMatchObject({ kind: "event", value: { kind: "pages" } });
    expect(update.bytes).toBeLessThan(READING_MAX_FRAME_BYTES);
  } finally {
    await stream.cancel();
  }
});

/** A journal file holding these rows, as the host writes one. */
function journalText(rows: object[]) {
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
  return lines.join("\n") + "\n";
}

/** A host journal loaded from a file holding these rows, as a restarted host reads it. */
async function journalOf(rows: object[]) {
  const dir = await mkdtemp(join(tmpdir(), "pe-page-cards-"));
  const file = join(dir, "partition-operations.json");
  await writeFile(file, journalText(rows));
  const scope = Scope.makeUnsafe();
  const journal = Context.get(
    await settle(Layer.buildWithScope(ActionJournalService.live(null, stateFixture(dir)), scope)),
    ActionJournalService,
  );
  return {
    journal,
    file,
    /** The file rewritten under the host, as another writer or a restore would leave it. */
    rewrite: (next: object[]) => writeFile(file, journalText(next)),
    close: () => settle(Scope.close(scope, Exit.void)),
  };
}
const cardsOnce = (journal: Parameters<typeof observePageCards>[0], count: number) =>
  new Promise<readonly PageCard[]>((resolve) => {
    const release = observePageCards(journal)((next) => {
      if (next.length === count) {
        release();
        resolve(next);
      }
    });
  });
const saved = (id: string) => ({
  id,
  state: "succeeded",
  prepared: { state: "ready", value: null },
  steps: [],
  result: { key: "page:@pages/field-card", capture: { sha256: sha, width: 1, height: 1 } },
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
  // A cold journal loads as the first reader subscribes: that reader is told only once it holds
  // its release, so the journal logs no listener failure.
  const failures = vi.spyOn(console, "error");
  const cards = await cardsOnce(journal, 2);
  expect(cards.map(({ id, outcome }) => [id, outcome.state])).toEqual([
    ["capturing", "refused"],
    ["saving", "uncertain"],
  ]);
  expect(failures).not.toHaveBeenCalledWith("Action receipt listener failed", expect.anything());
  failures.mockRestore();
  await close();
});

// The verifier's repro (2026-12-01): a reload that removes a row must reach the reader as fewer
// cards with a later stamp, though the rows left were written before the one removed.
test("a reloaded journal without a row sends its run's remaining cards, stamped later", async () => {
  const { journal, rewrite, close } = await journalOf([saved("kept"), saved("removed")]);
  const { emit, read, stream } = reader(observePageCards(journal));
  try {
    await cardsOnce(journal, 2);
    emit.view?.(view("completed"));
    const opened = await read();
    expect(opened.frame).toMatchObject({
      value: { pages: [{ cards: [{ id: "kept" }, { id: "removed" }] }] },
    });
    await rewrite([saved("kept")]);
    await journal.list();
    const update = await read();
    expect(update.frame).toMatchObject({
      value: { kind: "pages", run: { turn: "run-1" }, cards: [{ id: "kept" }] },
    });
    expect(pageEvent(update.frame).value.stamp.seq).toBeGreaterThan(
      pageSnapshot(opened.frame).value.pages[0]!.stamp.seq,
    );
  } finally {
    await stream.cancel();
    await close();
  }
});

/** A turn for the journal to answer new readers, so a test isolates what follows. */
const answered = () => new Promise((resolve) => setTimeout(resolve, 0));
const snapshotOf = Schema.decodeUnknownSync(
  Schema.Struct({ value: Schema.Struct({ ...SessionView.fields }) }),
);
const turnsOf = (
  pages: readonly { run: { turn: string }; cards: readonly { id: string }[] }[] | undefined,
) => pages?.map(({ run, cards }) => [run.turn, cards.map(({ id }) => id)]);

// The reconnect gap (2026-12-01): a browser that loaded earlier messages, lost its stream, and came
// back within one host start kept a card removed while it was away. A snapshot speaks only for its
// own rows' runs; its stamp tells the browser which earlier pages to read again.
test("a reconnect snapshot is later than every page read before it, and a re-read is current", async () => {
  const later = { ...codex, run: run("run-2") };
  const assistant = (ref: string, turn: string, size: number) => ({
    kind: "assistant" as const,
    ref: ItemRef.make(ref),
    run: run(turn),
    text: "x".repeat(size),
    streaming: false,
  });
  // run-1 sits only in earlier messages: run-2's long reply fills the snapshot's rows.
  const chat = view("completed", [
    tool("publish", "run-1", "pea.pe_do"),
    assistant("one", "run-1", 400_000),
    tool("again", "run-2", "pea.pe_do"),
    assistant("two", "run-2", 1_800_000),
  ]);
  const { journal, rewrite, close } = await journalOf([
    saved("old"),
    { ...saved("new"), caller: later },
  ]);
  const subscribe = async () => {
    const { emit, read, stream } = reader(observePageCards(journal));
    await answered();
    emit.view?.(chat);
    const { frame, bytes } = await read();
    expect(bytes).toBeLessThanOrEqual(READING_MAX_FRAME_BYTES);
    await stream.cancel();
    return snapshotOf(frame).value;
  };
  try {
    // 1. Subscribe: the snapshot carries its own rows' run, and no other.
    const first = await subscribe();
    expect(first.items.map(({ ref }) => ref)).toEqual(["again", "two"]);
    expect(turnsOf(first.pages)).toEqual([["run-2", ["new"]]]);
    // 2. Load earlier messages: run-1's card.
    const earlier = await readSessionPage(chat, "again", journal);
    expect(turnsOf(earlier.pages)).toEqual([["run-1", ["old"]]]);
    // 3. Disconnect (the stream above is cancelled); 4. run-1's last card leaves the journal.
    await rewrite([{ ...saved("new"), caller: later }]);
    await journal.list();
    // 5. Reconnect within the same host start: the snapshot is later than the page read before it,
    // so the browser reads that page again, and the re-read no longer has the card.
    const second = await subscribe();
    expect(second.pageStamp?.epoch).toBe(earlier.pageStamp.epoch);
    expect(second.pageStamp!.seq).toBeGreaterThan(earlier.pageStamp.seq);
    const again = await readSessionPage(chat, "again", journal);
    expect(again.pages).toEqual([]);
    expect(again.pageStamp.seq).toBeGreaterThanOrEqual(second.pageStamp!.seq);
  } finally {
    await close();
  }
});

// The verifier's repro (2026-12-02): a journal file that went away cleared the host's rows and
// told no open reader.
test("a journal that goes away clears its cards in every open reader and every later snapshot", async () => {
  const { journal, file, close } = await journalOf([saved("gone")]);
  const readers = [reader(observePageCards(journal)), reader(observePageCards(journal))];
  try {
    await answered();
    for (const { emit, read } of readers) {
      emit.view?.(view("completed"));
      expect(turnsOf(snapshotOf((await read()).frame).value.pages)).toEqual([["run-1", ["gone"]]]);
    }
    await rm(file);
    await journal.list();
    for (const { emit, read, quiet } of readers) {
      expect(await quiet()).toBe(false);
      expect((await read()).frame).toMatchObject({
        kind: "event",
        value: { kind: "pages", run: { turn: "run-1" }, cards: [], more: 0 },
      });
      emit.view?.(view("completed"));
      expect(snapshotOf((await read()).frame).value.pages).toEqual([]);
    }
  } finally {
    for (const { stream } of readers) await stream.cancel();
    await writeFile(file, journalText([]));
    await close();
  }
});

// The verifier's repro (2026-12-02): the engine's view came before the journal's first answer, so
// the snapshot said no run had cards, and the 20 updates after it overran the stream.
test("the first snapshot waits for the journal, so it holds every run's cards and nothing follows", async () => {
  const runs = Array.from({ length: 20 }, (_, n) => `run-${n}`);
  const { emit, read, quiet, stream } = reader();
  try {
    emit.view?.(
      view(
        "completed",
        runs.map((turn) => tool(`t-${turn}`, turn, "pea.pe_do")),
      ),
    );
    expect(await quiet()).toBe(true);
    emit.cards?.(runs.map((turn) => card(turn, turn, { state: "publishing" })));
    const opened = await read();
    expect(opened.frame).toMatchObject({ kind: "snapshot" });
    expect(snapshotOf(opened.frame).value.pages?.map(({ run }) => run.turn)).toEqual(runs);
    expect(await quiet()).toBe(true);
  } finally {
    await stream.cancel();
  }
});

test("older messages answer a failure, not a wait, when the journal cannot be read", async () => {
  const { journal, file, close } = await journalOf([saved("kept")]);
  try {
    await cardsOnce(journal, 1);
    // The journal's path now names a folder: every read of it fails.
    await rm(file);
    await mkdir(file);
    const outcome = await Promise.race([
      readSessionPage(view("completed"), null, journal).then(
        () => "answered",
        (error: unknown) => error,
      ),
      new Promise((resolve) => setTimeout(resolve, 5_000, "still waiting")),
    ]);
    expect(outcome).toBeInstanceOf(InvalidRead);
    expect(outcome).toMatchObject({ status: 503, problem: "session.pages" });
  } finally {
    // Closing the journal reads it too: give it back a file first.
    await rm(file, { recursive: true, force: true });
    await writeFile(file, journalText([saved("kept")]));
    await close();
  }
});

test("cards keep journal order, not clock order, and read past capture bytes", async () => {
  // 32 publications carrying 24 MiB of capture data, written with clocks running backwards.
  const data = "x".repeat((24 * 1024 * 1024) / 32);
  const { journal, close } = await journalOf(
    Array.from({ length: 32 }, (_, n) => ({
      ...saved(`p-${n}`),
      startedAt: `2026-12-01T12:00:${String(59 - n).padStart(2, "0")}Z`,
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
  expect(cards.map(({ id }) => id)).toEqual(Array.from({ length: 32 }, (_, n) => `p-${n}`));
  expect(JSON.stringify(cards)).not.toContain(data.slice(0, 64));
  await close();
});
