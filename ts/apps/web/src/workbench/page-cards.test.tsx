// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test } from "vite-plus/test";
import {
  CallRef,
  ItemRef,
  LaneId,
  SessionRef,
  type Item,
  type PageCard,
  type PageRun,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import { sessionMessages } from "./transcript";
import { applyPageUpdate, mergePageRuns } from "./page-cards";
import { PageLine, PageMoreLine, visibleText } from "./record-lines";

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
  pageEpoch: "start-1",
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
