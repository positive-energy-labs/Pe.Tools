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
import { applyPageRun, mergePageRuns } from "./page-cards";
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
const group = (turn: string, cards: PageCard[], revision = 1, more = 0): PageRun => ({
  run: run(turn),
  revision,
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
});

test("cards sit after their turn's last tool row in journal order, then a count of the rest", () => {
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
    "page:again",
    `page-more:${JSON.stringify(["t", "r2"])}`,
  ]);
  expect(messages.at(-1)?.parts).toEqual([{ type: "page-more", count: 9_980 }]);
  const { container } = render(<PageMoreLine count={9_980} />);
  expect(container.textContent).toBe("and 9,980 more Page publications in this reply");
});

test("an earlier publication of a republished Page still reads as its own publication", () => {
  const { container } = render(<PageLine card={card("first", "r1", published)} />);
  expect(container.querySelector("[data-page-state]")?.getAttribute("data-page-state")).toBe(
    "published",
  );
  expect(container.textContent).toContain("Pea published Page Field card");
  expect(container.textContent).not.toContain("again");
});

test("an update older than the run's held copy is ignored, in whatever order they arrive", () => {
  const older = group("r1", [card("first", "r1", { state: "publishing" })], 1);
  const newer = group("r1", [card("first", "r1", published)], 2);
  for (const pages of [
    applyPageRun(applyPageRun(undefined, older), newer),
    applyPageRun(applyPageRun(undefined, newer), older),
    mergePageRuns([newer], [older]),
  ])
    expect(pages).toEqual([newer]);
  // Another run's update leaves this run alone.
  expect(applyPageRun([newer], group("r2", [])).map(({ run }) => run.turn)).toEqual(["r1", "r2"]);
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
