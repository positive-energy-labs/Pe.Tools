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
  SessionItemUpdate,
  SessionRef,
  SessionView as SessionViewSchema,
  type Item,
  type PageCard,
  type PageRecord,
  type SessionItemsPage,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import { peReadings } from "#/host/resource-stream";
import { previousOf } from "#/host/resource-state";
import { sessionMessages } from "./transcript";
import { PageLine, visibleText } from "./record-lines";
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
/** A tool call as the host sends it: a Page publish carries its own card, or none. */
const tool = (ref: string, turn: string, page?: PageRecord): Item => ({
  kind: "tool",
  ref: ItemRef.make(ref),
  run: run(turn),
  call: CallRef.make(ref),
  server: "pea",
  name: "pe_do",
  label: "Publish a Page",
  title: "pe_do",
  phase: "done",
  engineCallId: `call-${ref}`,
  ...(page ? { page } : {}),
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
const card = (id: string, outcome: PageCard["outcome"], title = "Field card"): PageCard => ({
  id,
  slug: "field-card",
  title,
  outcome,
});
const view = (items: Item[]): SessionView => ({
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
});

test("each publish call's card sits right after its own tool row", () => {
  const messages = sessionMessages(
    view([
      tool("a", "r1", card("first", published)),
      tool("b", "r1"),
      reply("c", "r1"),
      // The same Page again in a later call, and a refused one: each on its own row.
      tool("d", "r2", card("again", published)),
      tool("e", "r2", card("refused", { state: "refused", phase: "check", detail: "bad" })),
    ]),
  );
  expect(messages.map(({ id }) => id)).toEqual([
    "a",
    "page:a",
    "b",
    "c",
    "d",
    "page:d",
    "e",
    "page:e",
  ]);
  expect(messages.find(({ id }) => id === "page:e")?.parts).toEqual([
    { type: "page", page: card("refused", { state: "refused", phase: "check", detail: "bad" }) },
  ]);
});

test("an earlier publication of a republished Page still reads as its own publication", () => {
  const { container } = render(<PageLine page={card("first", published)} />);
  expect(container.querySelector("[data-page-state]")?.getAttribute("data-page-state")).toBe(
    "published",
  );
  expect(container.textContent).toContain("Pea published Page Field card");
  expect(container.textContent).not.toContain("again");
});

test("a publish the host cannot vouch for says so and shows no outcome", () => {
  const { container } = render(<PageLine page={{ unreadable: true }} />);
  expect(container.querySelector("[data-page-state]")?.getAttribute("data-page-state")).toBe(
    "unreadable",
  );
  expect(container.textContent).toBe(
    "The host can't read its record of this Page publication right now, so no outcome is shown.",
  );
});

test("a call more than one publication claims shows no card, only that it is contested", () => {
  const { container } = render(<PageLine page={{ ambiguous: true }} />);
  expect(container.querySelector("[data-page-state]")?.getAttribute("data-page-state")).toBe(
    "ambiguous",
  );
  expect(container.textContent).toBe(
    "More than one Page publication claims this call, so no outcome is shown.",
  );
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
    <PageLine page={card("c", { state: "conflict", reason, detail: "409" })} />,
  );
  expect(container.textContent).toContain(sentence);
  expect(container.textContent).not.toContain("another publish");
});

test("card text loses characters that hide or reorder it, and keeps its line breaks", () => {
  expect(visibleText("Field‮card​\u0007 one\ntwo")).toBe("Fieldcard one\ntwo");
});

// The real reading and transcript, with the stream and the request for earlier messages stood in.
function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

function chat() {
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
  // Only the session reading hears session frames; the shell reading (the read marker's) is quiet.
  const follow = vi.spyOn(peReadings, "subscribe").mockImplementation((request, listener) => {
    if (request.kind === "agent-session") deliver = listener as (frame: unknown) => void;
    return () => {};
  });
  const registry = AtomRegistry.make();
  function Chat() {
    const current = previousOf(useAtomValue(sessionAtom(session)));
    const messages = current ? sessionMessages(current) : [];
    return <Lens session={current} messages={messages} />;
  }
  render(
    <RegistryContext.Provider value={registry}>
      <CurrentThreadViewOwner threadKey={session} registry={registry}>
        <Chat />
      </CurrentThreadViewOwner>
    </RegistryContext.Provider>,
  );
  const send = (frame: object) => act(() => deliver({ key: "agent-session", ...frame }));
  return {
    requests,
    snapshot: (items: Item[], olderItems = 0) =>
      send({
        kind: "snapshot",
        value: { ...Schema.encodeSync(SessionViewSchema)(view(items)), olderItems },
      }),
    /** The stream drops; the next snapshot opens it again. */
    drop: () => send({ kind: "stale" }),
    item: (item: Item, ordinal: number) =>
      send({
        kind: "event",
        value: Schema.encodeSync(SessionItemUpdate)({ kind: "item", ordinal, item }),
      }),
    /** The next request for earlier messages, answered when the test says. */
    answer: () => {
      const next = pending<typeof SessionItemsPage.Type>();
      requests.mockReturnValueOnce(next.promise);
      return (page: typeof SessionItemsPage.Type) =>
        act(async () => {
          next.resolve(page);
          await next.promise;
        });
    },
    click: () =>
      act(async () => screen.getByRole("button", { name: "Load older messages" }).click()),
    close: () => {
      registry.dispose();
      follow.mockRestore();
      vi.unstubAllGlobals();
    },
  };
}

const FIRST = /Pea published Page Field card/;
const SECOND = /Pea published Page Second card/;

test("a card changes and leaves with its own tool row, and earlier messages bring theirs", async () => {
  const reading = chat();
  try {
    await reading.snapshot(
      [tool("n1", "r2", card("new", { state: "publishing" }, "Second card"))],
      1,
    );
    expect(screen.queryByText(SECOND)).toBeNull();
    // The publish settles: the host sends the row again, its card updated in place.
    await reading.item(tool("n1", "r2", card("new", published, "Second card")), 1);
    expect(screen.getAllByText(SECOND)).toHaveLength(1);
    // Earlier messages carry their own rows' cards.
    const loaded = reading.answer();
    await reading.click();
    await loaded({ items: [tool("o1", "r1", card("old", published))], olderItems: 0 });
    expect(screen.getAllByText(FIRST)).toHaveLength(1);
    expect(reading.requests.mock.calls).toEqual([[session, "n1"]]);
    // The Page's row leaves the journal: the row comes again with no card.
    await reading.item(tool("n1", "r2"), 1);
    expect(screen.queryByText(SECOND)).toBeNull();
    expect(screen.getAllByText(FIRST)).toHaveLength(1);
  } finally {
    reading.close();
  }
});

test("a reconnect shows the cards its snapshot carries, with nothing read again", async () => {
  const reading = chat();
  try {
    await reading.snapshot([tool("n1", "r2", card("new", published, "Second card"))]);
    expect(screen.getAllByText(SECOND)).toHaveLength(1);
    await reading.snapshot([tool("n1", "r2", { unreadable: true })]);
    expect(screen.queryByText(SECOND)).toBeNull();
    expect(
      screen.getAllByText(
        "The host can't read its record of this Page publication right now, so no outcome is shown.",
      ),
    ).toHaveLength(1);
    expect(reading.requests).not.toHaveBeenCalled();
  } finally {
    reading.close();
  }
});

// The reviewer's repro (2026-12-02): earlier messages loaded before a disconnect kept a card the
// host had since dropped. A reopened stream drops them, and they page again through the host.
test("a reopened stream drops earlier messages it loaded, so a card removed while away goes", async () => {
  const reading = chat();
  try {
    await reading.snapshot([tool("n1", "r2", card("new", published, "Second card"))], 1);
    const loaded = reading.answer();
    await reading.click();
    await loaded({ items: [tool("o1", "r1", card("old", published))], olderItems: 0 });
    expect(screen.getAllByText(FIRST)).toHaveLength(1);
    // Away: the old publication's row leaves the journal. Back: the stream opens again.
    await reading.drop();
    await reading.snapshot([tool("n1", "r2", card("new", published, "Second card"))], 1);
    expect(screen.queryByText(FIRST)).toBeNull();
    expect(screen.getAllByText(SECOND)).toHaveLength(1);
    // Paging again goes through the host, which no longer has the card.
    const again = reading.answer();
    await reading.click();
    await again({ items: [tool("o1", "r1")], olderItems: 0 });
    expect(screen.queryByText(FIRST)).toBeNull();
    expect(reading.requests.mock.calls).toEqual([
      [session, "n1"],
      [session, "n1"],
    ]);
  } finally {
    reading.close();
  }
});
