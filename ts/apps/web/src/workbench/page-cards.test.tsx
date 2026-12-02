// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { Schema } from "effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  CallRef,
  ItemRef,
  LaneId,
  SessionRef,
  type Item,
  type PageCard,
  type PageRun,
  SessionPagesUpdate,
  SessionView as SessionViewSchema,
  type SessionItemsPage,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import { peReadings } from "#/host/resource-stream";
import { previousOf } from "#/host/resource-state";
import { sessionMessages } from "./transcript";
import { applyPageUpdate, mergePageRuns } from "./page-cards";
import { PageLine, PageMoreLine, visibleText } from "./record-lines";
import { sessionAtom } from "./session-reading";
import { loadSessionItems } from "./session-ports";
import { Lens } from "./lens/view";
import { CurrentThreadViewOwner } from "./thread-view";

vi.mock("./session-ports", async (actual) => ({
  ...(await actual<typeof import("./session-ports")>()),
  loadSessionItems: vi.fn(),
}));

afterEach(cleanup);

const session = SessionRef.make("t");
const run = (turn: string) => ({ thread: session, turn });
const tool = (ref: string, turn: string): Item => ({
  kind: "tool",
  ref: ItemRef.make(ref),
  run: run(turn),
  call: CallRef.make(ref),
  name: "pea.pe_do",
  title: "pe_do",
  phase: "done",
});
const reply = (ref: string, turn: string): Item => ({
  kind: "assistant",
  ref: ItemRef.make(ref),
  run: run(turn),
  text: "Done.",
  streaming: false,
});
const published = {
  state: "published",
  capture: { sha256: "a".repeat(64), width: 1, height: 1 },
} as const;
const card = (id: string, turn: string, outcome: PageCard["outcome"]): PageCard => ({
  id,
  run: run(turn),
  slug: "field-card",
  title: "Field card",
  outcome,
});
const group = (turn: string, cards: PageCard[], seq = 1, more = 0, epoch = "start-1"): PageRun => ({
  run: run(turn),
  stamp: { epoch, seq },
  cards,
  more,
});
const view = (items: Item[], pages: PageRun[]): SessionView => ({
  ref: session,
  title: "Pages",
  lineage: { root: session },
  model: { lane: { kind: "legacy", id: LaneId.make("codex"), engine: "codex" }, model: "f" },
  runs: [],
  delivery: { busy: false },
  items,
  children: [],
  background: [],
  queued: [],
  environment: null,
  pages,
  pageStamp: { epoch: "start-1", seq: 1 },
});

test("cards sit after their turn's last tool row: a count of the earlier ones, then the newest", () => {
  const messages = sessionMessages(
    view(
      [tool("a", "r1"), tool("b", "r1"), reply("c", "r1"), tool("d", "r2")],
      [
        group("r1", [
          card("first", "r1", published),
          card("refused", "r1", { state: "refused", phase: "check", detail: "bad" }),
        ]),
        group("r2", [card("again", "r2", published)], 1, 9_980),
        group("r9", [card("nowhere", "r9", published)]),
      ],
    ),
  );
  expect(messages.map(({ id }) => id)).toEqual([
    "a",
    "b",
    "page:first",
    "page:refused",
    "c",
    "d",
    `page-more:${JSON.stringify(["t", "r2"])}`,
    "page:again",
  ]);
  expect(messages.at(-2)?.parts).toEqual([{ type: "page-more", count: 9_980 }]);
  const { container } = render(<PageMoreLine count={9_980} />);
  expect(container.textContent).toBe("9,980 earlier Page publications in this reply");
});

test("an earlier publication of a republished Page still reads as its own publication", () => {
  const { container } = render(<PageLine card={card("first", "r1", published)} />);
  expect(container.querySelector("[data-page-state]")?.getAttribute("data-page-state")).toBe(
    "published",
  );
  expect(container.textContent).toContain("Pea published Page Field card");
  expect(container.textContent).not.toContain("again");
});

const cardIds = (view: SessionView) =>
  sessionMessages(view).flatMap(({ parts }) =>
    parts.flatMap((part) => (part.type === "page" ? [part.card.id] : [])),
  );

// The verifier's repro (2026-12-01): a journal reload removed a row the reader still showed.
test("an update with fewer cards and a later stamp drops the card the journal lost", () => {
  const held = view(
    [tool("a", "r1")],
    [group("r1", [card("kept", "r1", published), card("removed", "r1", published)], 7)],
  );
  expect(cardIds(applyPageUpdate(held, group("r1", [card("kept", "r1", published)], 8)))).toEqual([
    "kept",
  ]);
});

test("an empty update clears its run", () => {
  const held = view([tool("a", "r1")], [group("r1", [card("last", "r1", published)], 3)]);
  expect(cardIds(applyPageUpdate(held, group("r1", [], 4)))).toEqual([]);
});

test("a row that moved between runs leaves one and joins the other", () => {
  const held = view(
    [tool("a", "r1"), tool("b", "r2")],
    [group("r1", [card("moved", "r1", published)], 3)],
  );
  const after = [group("r1", [], 4), group("r2", [card("moved", "r2", published)], 5)].reduce(
    applyPageUpdate,
    held,
  );
  expect(sessionMessages(after).map(({ id }) => id)).toEqual(["a", "b", "page:moved"]);
});

test("out-of-order updates keep the later set, and another host start's are ignored", () => {
  const held = view([tool("a", "r1")], []);
  const earlier = group("r1", [card("first", "r1", { state: "publishing" })], 6);
  const later = group("r1", [card("first", "r1", published)], 7);
  for (const order of [
    [earlier, later],
    [later, earlier],
  ])
    expect(order.reduce(applyPageUpdate, held).pages).toEqual([later]);
  expect(
    applyPageUpdate(held, group("r1", [card("stale", "r1", published)], 99, 0, "start-0")).pages,
  ).toEqual([]);
  // Two readings from one start: each run keeps its later copy, the live one on a tie.
  expect(mergePageRuns([later], [earlier])).toEqual([later]);
  const tie = group("r1", [], 7);
  expect(mergePageRuns([later], [tie])).toEqual([tie]);
});

test.each([
  [
    "changed",
    "Page Field card was not published: the Page changed before it saved. Nothing was overwritten.",
  ],
  [
    "claimed",
    "Page Field card was not published: more than one place claims this Page's name. Nothing was overwritten.",
  ],
  ["other", "Page Field card was not published: the save was refused; the details say why."],
] as const)("a %s conflict says only what the journal recorded", (reason, sentence) => {
  const { container } = render(
    <PageLine card={card("c", "r1", { state: "conflict", reason, detail: "409" })} />,
  );
  expect(container.textContent).toContain(sentence);
  expect(container.textContent).not.toContain("another publish");
});

test("card text loses characters that hide or reorder it, and keeps its line breaks", () => {
  expect(visibleText("Field‮card​\u0007 one\ntwo")).toBe("Fieldcard one\ntwo");
});

// Reconnects (2026-12-01, 2026-12-02): the real reading and transcript, with the stream and the
// request for earlier messages stood in. A snapshot speaks for its own rows' runs; a page of
// earlier messages read before it is read again, its rows staying on screen until it answers.
const earlier = (pages: PageRun[], seq: number): typeof SessionItemsPage.Type => ({
  items: [tool("o1", "r1")],
  olderItems: 0,
  pages,
  pageStamp: { epoch: "start-1", seq },
});
const snapshot = (seq: number, pages: PageRun[], items = [tool("n1", "r2")], olderItems = 1) => ({
  ...view(items, pages),
  olderItems,
  pageStamp: { epoch: "start-1", seq },
});
function pending<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function reconnecting() {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const requests = vi.mocked(loadSessionItems);
  requests.mockReset();
  let deliver!: (frame: unknown) => void;
  const follow = vi.spyOn(peReadings, "subscribe").mockImplementation((_, listener) => {
    deliver = listener as (frame: unknown) => void;
    return () => {};
  });
  const registry = AtomRegistry.make();
  function Chat() {
    const current = previousOf(useAtomValue(sessionAtom(session)));
    const messages = current ? sessionMessages(current) : [];
    return <Lens session={current} messages={messages} />;
  }
  const { container } = render(
    <RegistryContext.Provider value={registry}>
      <CurrentThreadViewOwner threadKey={session} registry={registry}>
        <Chat />
      </CurrentThreadViewOwner>
    </RegistryContext.Provider>,
  );
  // Every committed state of the transcript, to prove nothing emptied between two checks.
  const shown: string[] = [];
  const watch = new MutationObserver(() => shown.push(container.textContent ?? ""));
  watch.observe(container, { subtree: true, childList: true, characterData: true });
  const send = (frame: object) => act(() => deliver({ key: "agent-session", ...frame }));
  return {
    shown,
    requests,
    snapshot: (value: SessionView, stale = false) =>
      send({
        kind: "snapshot",
        value: Schema.encodeSync(SessionViewSchema)(value),
        ...(stale ? { stale } : {}),
      }),
    update: (value: PageRun) =>
      send({
        kind: "event",
        value: Schema.encodeSync(SessionPagesUpdate)({ kind: "pages", ...value }),
      }),
    /** The next request for earlier messages, answered when the test says. */
    answer: () => {
      const next = pending<typeof SessionItemsPage.Type>();
      requests.mockReturnValueOnce(next.promise);
      return async (page: typeof SessionItemsPage.Type | Error) => {
        await act(async () => {
          if (page instanceof Error) next.reject(page);
          else next.resolve(page);
          await next.promise.catch(() => undefined);
        });
      };
    },
    click: () =>
      act(async () => screen.getByRole("button", { name: "Load older messages" }).click()),
    rows: () => container.textContent ?? "",
    close: () => {
      watch.disconnect();
      registry.dispose();
      follow.mockRestore();
      vi.unstubAllGlobals();
    },
  };
}

const oldCard = card("old", "r1", published);
const newCard = { ...card("new", "r2", published), title: "Second card" };
const OLD = /Pea published Page Field card/;
const NEW = /Pea published Page Second card/;
const FAILED = "Older messages could not be loaded. Try again.";

test("a same-start reconnect reads earlier messages again, and a card removed while away goes", async () => {
  const chat = reconnecting();
  try {
    // 1. Subscribe; 2. load earlier messages, whose run r1 holds the only "old" card.
    await chat.snapshot(snapshot(1, [group("r2", [newCard], 1)]));
    const loaded = chat.answer();
    await chat.click();
    await loaded(earlier([group("r1", [oldCard], 1)], 1));
    expect(screen.getAllByText(OLD)).toHaveLength(1);
    // 3. Disconnect; 4. the host drops r1's last card; 5. reconnect within the same host start.
    const reread = chat.answer();
    await chat.snapshot(snapshot(1, [group("r2", [newCard], 1)]), true);
    await chat.snapshot(snapshot(3, [group("r2", [newCard], 3)]));
    await reread(earlier([], 3));
    // 6. The card is gone and the reply's own card stays; the page was read by its own cursor.
    expect(screen.queryByText(OLD)).toBeNull();
    expect(screen.getAllByText(NEW)).toHaveLength(1);
    expect(chat.requests.mock.calls).toEqual([
      [session, "n1"],
      [session, "n1"],
    ]);
  } finally {
    chat.close();
  }
});

// The verifier's finding 2 (2026-12-02): a newer snapshot with no journal change dropped a loaded
// earlier reply, and each drop needed a click to undo.
test("a newer snapshot with nothing changed keeps every row and card, with no click", async () => {
  const chat = reconnecting();
  try {
    await chat.snapshot(snapshot(1, [group("r2", [newCard], 1)]));
    const loaded = chat.answer();
    await chat.click();
    await loaded(earlier([group("r1", [oldCard], 1)], 1));
    const before = chat.rows();
    const from = chat.shown.length;
    const reread = chat.answer();
    await chat.snapshot(snapshot(1, [group("r2", [newCard], 1)]), true);
    await chat.snapshot(snapshot(2, [group("r2", [newCard], 2)]));
    // While the page is read again its rows and card stay.
    expect(chat.rows()).toBe(before);
    await reread(earlier([group("r1", [oldCard], 2)], 2));
    expect(chat.rows()).toBe(before);
    expect(screen.getAllByText(OLD)).toHaveLength(1);
    expect(screen.getAllByText(NEW)).toHaveLength(1);
    // No state in between drew anything else, and only the re-read asked the host again.
    expect(chat.shown.slice(from).every((text) => text === before)).toBe(true);
    expect(chat.requests).toHaveBeenCalledTimes(2);
  } finally {
    chat.close();
  }
});

test("a failed re-read keeps the rows, says so, and its retry brings them current", async () => {
  const chat = reconnecting();
  try {
    await chat.snapshot(snapshot(1, [group("r2", [newCard], 1)]));
    const loaded = chat.answer();
    await chat.click();
    await loaded(earlier([group("r1", [oldCard], 1)], 1));
    const failed = chat.answer();
    await chat.snapshot(snapshot(2, [group("r2", [newCard], 2)]));
    await failed(new Error("503"));
    expect(screen.getAllByText(OLD)).toHaveLength(1);
    expect(screen.getAllByText(FAILED)).toHaveLength(1);
    const retried = chat.answer();
    await chat.click();
    await retried(earlier([], 2));
    expect(screen.queryByText(OLD)).toBeNull();
    expect(screen.queryByText(FAILED)).toBeNull();
    expect(chat.requests.mock.calls.at(-1)).toEqual([session, "n1"]);
  } finally {
    chat.close();
  }
});

// The verifier's injection (2026-12-02): a same-start update stamped before the latest snapshot
// restored a card that snapshot had left out.
test("an update stamped at or below the latest snapshot is ignored for every run", async () => {
  const chat = reconnecting();
  try {
    await chat.snapshot(snapshot(8, []));
    await chat.update(group("r2", [newCard], 7));
    await chat.update(group("r2", [newCard], 8));
    expect(screen.queryByText(NEW)).toBeNull();
    await chat.update(group("r2", [newCard], 9));
    expect(screen.getAllByText(NEW)).toHaveLength(1);
  } finally {
    chat.close();
  }
});

test("rows a reconnect keeps from before its snapshot keep their cards until a re-read answers", async () => {
  const chat = reconnecting();
  try {
    // The reading held r1's row and r2's; the reconnect's snapshot starts at r2's.
    await chat.snapshot(
      snapshot(
        1,
        [group("r1", [oldCard], 1), group("r2", [newCard], 1)],
        [tool("o1", "r1"), tool("n1", "r2")],
        0,
      ),
    );
    const before = chat.rows();
    const reread = chat.answer();
    await chat.snapshot(snapshot(3, [group("r2", [newCard], 3)]));
    expect(chat.rows()).toBe(before);
    expect(chat.requests.mock.calls).toEqual([[session, "n1"]]);
    // The host dropped r1's card while away: the re-read says so.
    await reread(earlier([], 3));
    expect(screen.queryByText(OLD)).toBeNull();
    expect(screen.getAllByText(NEW)).toHaveLength(1);
  } finally {
    chat.close();
  }
});
