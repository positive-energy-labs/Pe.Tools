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
  Item,
  ItemRef,
  LaneId,
  SessionItemUpdate,
  SessionRef,
  SessionView,
  type PageCard,
} from "@pe/agent-contracts/pea-session";
import { resourceResponse } from "@pe/runtime/resource-stream";
import { observeEngine, readSessionItems, readSessionPage } from "../src/engine/host.ts";
import { InvalidRead } from "@pe/host-internal/read-errors";
import type { SessionEnginePort } from "../src/engine/background.ts";
import {
  callKey,
  observePageCards,
  pageCardOf,
  readPageCards,
  type CallCards,
  type PageCardSource,
} from "../src/page-cards.ts";
import { ActionJournalService } from "../src/receipt-services.ts";
import { settle } from "./effect-test.ts";

const sha = "a".repeat(64);
const input = { kind: "page", slug: "field-card", title: "Field card", html: "<!doctype html>" };
// Each engine names its own call: Codex's call id, Claude's tool use. The row's run records it.
const codex = {
  kind: "pea",
  context: "c",
  thread: "t-codex",
  run: { thread: "t-codex", turn: "run-1", engineCallId: "call_publish" },
};
const claude = {
  kind: "pea",
  context: "c",
  thread: "t-claude",
  run: { thread: "t-claude", turn: "run-1", engineCallId: "toolu_publish" },
};
/** A Codex caller in run-1 that named its call `engineCallId`. */
const calling = (engineCallId: string) => ({ ...codex, run: { ...codex.run, engineCallId } });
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
  expect(pageCardOf(row(fields))?.card.outcome).toEqual(outcome);
});

test("a card's call is its run and the engine's id; a row without one has no card", () => {
  expect(pageCardOf(row({ caller: codex }))?.call).toBe(
    callKey({ thread: "t-codex", turn: "run-1" }, "call_publish"),
  );
  expect(pageCardOf(row({ caller: claude }))?.call).toBe(
    callKey({ thread: "t-claude", turn: "run-1" }, "toolu_publish"),
  );
  // An engine that sent no call id, a CLI or external caller, or a row from before the id.
  expect(
    pageCardOf(row({ caller: { ...codex, run: { thread: "t-codex", turn: "run-1" } } })),
  ).toBeUndefined();
  expect(pageCardOf(row({ caller: { ...codex, run: undefined } }))).toBeUndefined();
  expect(pageCardOf(row({ caller: { kind: "human", via: "local" } }))).toBeUndefined();
  expect(pageCardOf(row({ key: "page.export" }))).toBeUndefined();
});

const session = SessionRef.make("t-codex");
const run = (turn: string, thread = session) => ({ thread, turn });
/**
 * A Page publish call as the host projects it from either engine (`pea.pe_do`, `mcp__pea__pe_do`):
 * Pea's server, the tool's own name, and the engine's own call id.
 */
const publishCall = (
  ref: string,
  turn: string,
  engineCallId: string | undefined,
  thread = session,
  name = "pe_do",
  server = "pea",
): Item => ({
  kind: "tool",
  ref: ItemRef.make(ref),
  run: run(turn, thread),
  call: CallRef.make(ref),
  server,
  name,
  label: name,
  title: name,
  phase: "done",
  input,
  ...(engineCallId ? { engineCallId } : {}),
});
const reply = (ref: string, turn: string): Item => ({
  kind: "assistant",
  ref: ItemRef.make(ref),
  run: run(turn),
  text: "Done.",
  streaming: false,
});
const view = (
  items: Item[],
  phase: "running" | "completed" = "completed",
  thread = session,
): SessionView => ({
  ref: thread,
  title: "Pages",
  lineage: { root: thread },
  model: { lane: { kind: "legacy", id: LaneId.make("codex"), engine: "codex" }, model: "fixture" },
  runs: [{ ref: run("run-1", thread), phase, ordinal: 1 }],
  delivery: phase === "running" ? { busy: true, run: run("run-1", thread) } : { busy: false },
  items,
  children: [],
  background: [],
  queued: [],
  environment: null,
});
const card = (id: string, outcome: PageCard["outcome"]): PageCard => ({
  id,
  slug: "field-card",
  title: "Field card",
  outcome,
});
const published = {
  state: "published",
  capture: { sha256: sha, width: 1, height: 1 },
} as const;
const cardsOf = (...entries: [string, string, string, PageCard][]): CallCards =>
  new Map(entries.map(([thread, turn, call, value]) => [callKey({ thread, turn }, call), value]));

/** The host's session reading, driven by a fake engine and a fake journal or a real one. */
function reader(source?: PageCardSource) {
  const request = { kind: "agent-session", session } satisfies ReadingRequest;
  const url = new URL("http://host/pe/resources");
  url.searchParams.set("keys", JSON.stringify([request]));
  const emit: {
    view?: (view: SessionView) => void;
    item?: (item: Item, ordinal: number) => void;
    cards?: (cards: CallCards) => void;
  } = {};
  const observeSession: SessionEnginePort["observeSession"] = (_ref, listener) => {
    emit.view = (snapshot) => listener({ snapshot });
    emit.item = (item, ordinal) => listener({ kind: "item", item, ordinal });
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
const snapshotOf = (frame: unknown) =>
  Schema.decodeUnknownSync(Schema.Struct({ kind: Schema.Literal("snapshot"), value: SessionView }))(
    frame,
  ).value;
const updateOf = (frame: unknown) =>
  Schema.decodeUnknownSync(
    Schema.Struct({ kind: Schema.Literal("event"), value: SessionItemUpdate }),
  )(frame).value.item;
/** Each tool item's ref with the id of the card it carries (or its unreadable note). */
const cardsOn = (items: readonly Item[]) =>
  items.flatMap((item) =>
    item.kind === "tool"
      ? [
          [
            item.ref,
            item.page &&
              ("unreadable" in item.page
                ? "unreadable"
                : "ambiguous" in item.page
                  ? "ambiguous"
                  : item.page.id),
          ],
        ]
      : [],
  );

test("each engine's card joins only the tool item its own call id names", () => {
  const codexRow = pageCardOf(row({ id: "codex-row", caller: codex }))!;
  const claudeRow = pageCardOf(row({ id: "claude-row", caller: claude }))!;
  const cards: CallCards = new Map([
    [codexRow.call, codexRow.card],
    [claudeRow.call, claudeRow.card],
  ]);
  const claudeThread = SessionRef.make("t-claude");
  for (const [thread, items, expected] of [
    [
      session,
      [
        publishCall("codex-pub", "run-1", "call_publish"),
        // The same run, another call: no card. Another run, the same id: no card.
        publishCall("codex-other", "run-1", "call_other"),
        publishCall("codex-elsewhere", "run-2", "call_publish"),
        // A call the engine did not name.
        publishCall("codex-unnamed", "run-1", undefined),
      ],
      [
        ["codex-pub", "codex-row"],
        ["codex-other", undefined],
        ["codex-elsewhere", undefined],
        ["codex-unnamed", undefined],
      ],
    ],
    [
      claudeThread,
      [publishCall("claude-pub", "run-1", "toolu_publish", claudeThread)],
      [["claude-pub", "claude-row"]],
    ],
  ] as const) {
    const page = readSessionItems(view([...items], "completed", thread), null, cards);
    expect(cardsOn(Schema.decodeUnknownSync(Schema.Array(Item))(page.items))).toEqual(expected);
  }
});

test("a card rides on its publishing call; a republish and a refusal each ride on their own", async () => {
  const { emit, read, quiet, stream } = reader();
  try {
    emit.cards?.(cardsOf(["t-codex", "run-1", "call_first", card("first", published)]));
    emit.view?.(view([publishCall("first", "run-1", "call_first"), reply("said", "run-1")]));
    expect(cardsOn(snapshotOf((await read()).frame).items)).toEqual([["first", "first"]]);
    // The same slug again in a later call, then a refused one: each its own item and card.
    emit.item?.(publishCall("again", "run-2", "call_again"), 2);
    expect(updateOf((await read()).frame)).not.toHaveProperty("page");
    emit.cards?.(
      cardsOf(
        ["t-codex", "run-1", "call_first", card("first", published)],
        ["t-codex", "run-2", "call_again", card("again", published)],
        [
          "t-codex",
          "run-2",
          "call_refused",
          card("refused", { state: "refused", phase: "check", detail: "bad" }),
        ],
      ),
    );
    expect(cardsOn([updateOf((await read()).frame)])).toEqual([["again", "again"]]);
    emit.item?.(publishCall("refused", "run-2", "call_refused"), 3);
    const refused = updateOf((await read()).frame);
    expect(refused).toMatchObject({
      ref: "refused",
      page: { id: "refused", outcome: { state: "refused", phase: "check" } },
    });
    // The first call's item never went out again: its card did not change.
    expect(await quiet()).toBe(true);
  } finally {
    await stream.cancel();
  }
});

test("a publish still open when its turn ends reads unconfirmed", async () => {
  const { emit, read, stream } = reader();
  try {
    emit.cards?.(
      cardsOf(["t-codex", "run-1", "call_first", card("first", { state: "publishing" })]),
    );
    emit.view?.(view([publishCall("first", "run-1", "call_first")], "running"));
    expect(snapshotOf((await read()).frame).items[0]).toMatchObject({
      page: { outcome: { state: "publishing" } },
    });
    emit.view?.(view([publishCall("first", "run-1", "call_first")], "completed"));
    expect(snapshotOf((await read()).frame).items[0]).toMatchObject({
      page: { outcome: { state: "unconfirmed" } },
    });
  } finally {
    await stream.cancel();
  }
});

test("the first snapshot waits for the journal, so it never shows a call without its card", async () => {
  const { emit, read, quiet, stream } = reader();
  try {
    emit.view?.(view([publishCall("first", "run-1", "call_first")]));
    expect(await quiet()).toBe(true);
    emit.cards?.(cardsOf(["t-codex", "run-1", "call_first", card("first", published)]));
    expect(cardsOn(snapshotOf((await read()).frame).items)).toEqual([["first", "first"]]);
    expect(await quiet()).toBe(true);
  } finally {
    await stream.cancel();
  }
});

test("a 10,000-call chat reopens within one frame and sends one card's change as its item", async () => {
  const calls = Array.from({ length: 10_000 }, (_, n) => `run-${n}`);
  const items = calls.map((turn) => publishCall(`t-${turn}`, turn, `call-${turn}`));
  const entries = calls.map((turn): [string, string, string, PageCard] => [
    "t-codex",
    turn,
    `call-${turn}`,
    card(turn, published),
  ]);
  const { emit, read, stream } = reader();
  try {
    emit.cards?.(cardsOf(...entries));
    emit.view?.(view(items));
    const opened = await read();
    expect(opened.bytes).toBeLessThanOrEqual(READING_MAX_FRAME_BYTES);
    const sent = snapshotOf(opened.frame);
    const started = performance.now();
    emit.cards?.(
      cardsOf(
        ...entries.map(([thread, turn, call, value]): [string, string, string, PageCard] =>
          turn === "run-9999"
            ? [thread, turn, call, { ...value, outcome: { state: "failed", detail: "EACCES" } }]
            : [thread, turn, call, value],
        ),
      ),
    );
    const update = await read();
    process.stderr.write(
      `10,000-call chat: reopen ${opened.bytes} B carrying ${sent.items.length} items, one-card change ${update.bytes} B in ${Math.round(performance.now() - started)} ms\n`,
    );
    expect(updateOf(update.frame)).toMatchObject({
      ref: "t-run-9999",
      page: { outcome: { state: "failed" } },
    });
    expect(update.bytes).toBeLessThan(1_024);
    // Earlier messages carry their own calls' cards.
    const earlier = readSessionItems(
      view(items),
      "t-run-5000",
      new Map(
        entries.map(([thread, turn, call, value]) => [callKey({ thread, turn }, call), value]),
      ),
    );
    expect(cardsOn(Schema.decodeUnknownSync(Schema.Array(Item))(earlier.items)).at(-1)).toEqual([
      "t-run-4999",
      "run-4999",
    ]);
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
      if (next?.size === count) {
        release();
        resolve([...next.values()].flatMap((card) => ("ambiguous" in card ? [] : [card])));
      }
    });
  });
/** A publication that succeeded, made by the call named for it. */
const saved = (id: string) => ({
  id,
  caller: calling(id),
  state: "succeeded",
  prepared: { state: "ready", value: null },
  steps: [],
  result: { key: "page:@pages/field-card", capture: { sha256: sha, width: 1, height: 1 } },
});

test("after a restart the journal on disk gives each open publish its true reading", async () => {
  const { journal, close } = await journalOf([
    // The host stopped while this one was still checking or capturing.
    {
      id: "capturing",
      caller: calling("capturing"),
      state: "running",
      prepared: { state: "unprepared" },
      steps: [],
    },
    // And this one inside its write.
    {
      id: "saving",
      caller: calling("saving"),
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

/** A turn for the journal to answer new readers, so a test isolates what follows. */
const answered = () => new Promise((resolve) => setTimeout(resolve, 0));
const chat = () =>
  view([publishCall("kept", "run-1", "kept"), publishCall("removed", "run-1", "removed")]);

test("a journal row that leaves takes its card off its item, and nothing else is re-sent", async () => {
  const { journal, rewrite, close } = await journalOf([saved("kept"), saved("removed")]);
  const { emit, read, quiet, stream } = reader(observePageCards(journal));
  try {
    await answered();
    emit.view?.(chat());
    expect(cardsOn(snapshotOf((await read()).frame).items)).toEqual([
      ["kept", "kept"],
      ["removed", "removed"],
    ]);
    await rewrite([saved("kept")]);
    await journal.list();
    expect(cardsOn([updateOf((await read()).frame)])).toEqual([["removed", undefined]]);
    expect(await quiet()).toBe(true);
  } finally {
    await stream.cancel();
    await close();
  }
});

test("a reconnect and an earlier page each show the journal's cards as they stand", async () => {
  const { journal, rewrite, close } = await journalOf([saved("kept"), saved("removed")]);
  const subscribe = async () => {
    const { emit, read, stream } = reader(observePageCards(journal));
    await answered();
    emit.view?.(chat());
    const { frame } = await read();
    await stream.cancel();
    return cardsOn(snapshotOf(frame).items);
  };
  try {
    expect(await subscribe()).toEqual([
      ["kept", "kept"],
      ["removed", "removed"],
    ]);
    // Away from the stream, a card leaves the journal; coming back needs nothing re-read.
    await rewrite([saved("kept")]);
    await journal.list();
    expect(await subscribe()).toEqual([
      ["kept", "kept"],
      ["removed", undefined],
    ]);
    const earlier = await readSessionPage(chat(), "removed", journal);
    expect(cardsOn(Schema.decodeUnknownSync(Schema.Array(Item))(earlier.items))).toEqual([
      ["kept", "kept"],
    ]);
  } finally {
    await close();
  }
});

// The verifier's repro (2026-12-02): a journal file that went away cleared the host's rows and
// told no open reader.
test("a journal that goes away takes each open reader's cards with it", async () => {
  const { journal, file, close } = await journalOf([saved("kept")]);
  const readers = [reader(observePageCards(journal)), reader(observePageCards(journal))];
  try {
    await answered();
    for (const { emit, read } of readers) {
      emit.view?.(chat());
      expect(cardsOn(snapshotOf((await read()).frame).items)).toEqual([
        ["kept", "kept"],
        ["removed", undefined],
      ]);
    }
    await rm(file);
    await journal.list();
    for (const { read } of readers)
      expect(cardsOn([updateOf((await read()).frame)])).toEqual([["kept", undefined]]);
  } finally {
    for (const { stream } of readers) await stream.cancel();
    await writeFile(file, journalText([]));
    await close();
  }
});

test("a journal that cannot be read shows a Page publish without a card and says so", async () => {
  const { journal, file, close } = await journalOf([saved("kept")]);
  const { emit, read, stream } = reader(observePageCards(journal));
  try {
    await answered();
    emit.view?.(chat());
    expect(cardsOn(snapshotOf((await read()).frame).items)).toEqual([
      ["kept", "kept"],
      ["removed", undefined],
    ]);
    // The journal's path now names a folder: every read of it fails.
    await rm(file);
    await mkdir(file);
    await journal.list().catch(() => {});
    const shown = [updateOf((await read()).frame), updateOf((await read()).frame)];
    expect(cardsOn(shown)).toEqual([
      ["kept", "unreadable"],
      ["removed", "unreadable"],
    ]);
    // Older messages answer a failure, not a wait and never a stale card.
    const outcome = await Promise.race([
      readSessionPage(chat(), null, journal).then(
        () => "answered",
        (error: unknown) => error,
      ),
      new Promise((resolve) => setTimeout(resolve, 5_000, "still waiting")),
    ]);
    expect(outcome).toBeInstanceOf(InvalidRead);
    expect(outcome).toMatchObject({ status: 503, problem: "session.pages" });
  } finally {
    await stream.cancel();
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

// Pea's shell holds its run's token, so it can present another call's id inside its own run.
test("two rows claiming one call show no card on it, and only a pe_do call takes a card", async () => {
  const { journal, close } = await journalOf([
    { ...saved("first"), caller: calling("call_twice") },
    { ...saved("forged"), caller: calling("call_twice") },
    saved("alone"),
  ]);
  try {
    const items = [
      publishCall("twice", "run-1", "call_twice"),
      publishCall("alone", "run-1", "alone"),
      // The same call id on a tool that is not Pea's pe_do: never a card.
      publishCall("shell", "run-1", "alone", session, "shell"),
      publishCall("other", "run-1", "alone", session, "pe_do", "other-server"),
    ];
    const page = readSessionItems(view(items), null, await readPageCards(journal));
    expect(cardsOn(Schema.decodeUnknownSync(Schema.Array(Item))(page.items))).toEqual([
      ["twice", "ambiguous"],
      ["alone", "alone"],
      ["shell", undefined],
      ["other", undefined],
    ]);
  } finally {
    await close();
  }
});

test("a refresh snapshot keeps the rows sent before it live, so a journal change still reaches them", async () => {
  const reply = (ref: string, size: number): Item => ({
    kind: "assistant",
    ref: ItemRef.make(ref),
    run: run("run-1"),
    text: "x".repeat(size),
    streaming: false,
  });
  const { emit, read, stream } = reader();
  try {
    emit.cards?.(cardsOf(["t-codex", "run-1", "call_first", card("first", published)]));
    emit.view?.(view([publishCall("first", "run-1", "call_first"), reply("one", 1_400_000)]));
    expect(snapshotOf((await read()).frame).olderItems).toBe(0);
    // A refresh whose window no longer reaches the publish: the reader keeps that row.
    emit.view?.(
      view([
        publishCall("first", "run-1", "call_first"),
        reply("one", 1_400_000),
        reply("two", 1_400_000),
      ]),
    );
    expect(snapshotOf((await read()).frame).olderItems).toBeGreaterThan(0);
    emit.cards?.(new Map());
    expect(cardsOn([updateOf((await read()).frame)])).toEqual([["first", undefined]]);
  } finally {
    await stream.cancel();
  }
});
