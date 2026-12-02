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
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import { sessionMessages } from "./transcript";
import { mergePageRuns, withRunCards } from "./page-cards";
import { PageLine, visibleText } from "./record-lines";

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
const published = (latest: boolean) =>
  ({
    state: "published",
    capture: { sha256: "a".repeat(64), width: 1, height: 1 },
    latest,
  }) as const;
const card = (id: string, turn: string, outcome: PageCard["outcome"]): PageCard => ({
  id,
  run: run(turn),
  slug: "field-card",
  title: "Field card",
  outcome,
});
const view = (items: Item[], pages: PageCard[]): SessionView => ({
  ref: session,
  title: "Pages",
  lineage: { root: session },
  model: { lane: { kind: "legacy", id: LaneId.make("codex"), engine: "codex" }, model: "f" },
  runs: [],
  delivery: { busy: false },
  items,
  children: [],
  background: [],
  pages,
});
const pageParts = (messages: ReturnType<typeof sessionMessages>) =>
  messages.flatMap(({ parts }) => parts.flatMap((part) => (part.type === "page" ? [part] : [])));

test("cards sit after their turn's last tool row in journal order, and an earlier one points on", () => {
  const messages = sessionMessages(
    view(
      [tool("a", "r1"), tool("b", "r1"), reply("c", "r1"), tool("d", "r2")],
      [
        card("first", "r1", published(false)),
        card("refused", "r1", { state: "refused", phase: "check", detail: "bad" }),
        card("again", "r2", published(true)),
        card("nowhere", "r9", published(false)),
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
  ]);
  expect(messages[2]?.parts).toMatchObject([{ type: "page", laterId: "page:again" }]);
  expect(messages[3]?.parts[0]).not.toHaveProperty("laterId");
  expect(messages[6]?.parts[0]).not.toHaveProperty("laterId");
});

test("after older messages load, every earlier publication points at the chat's latest", () => {
  // The live reading holds the latest publication; two earlier ones arrive with older messages.
  const live = view([tool("e", "r3")], [card("third", "r3", published(true))]);
  const olderPages = [
    card("first", "r1", published(false)),
    card("second", "r2", published(false)),
  ];
  const parts = pageParts(
    sessionMessages({
      ...live,
      items: [tool("a", "r1"), tool("b", "r2")],
      pages: mergePageRuns(olderPages, live.pages),
    }),
  );
  expect(parts.map(({ card, laterId }) => [card.id, laterId])).toEqual([
    ["first", "page:third"],
    ["second", "page:third"],
  ]);
});

test("an earlier publication whose latest is not loaded says so without a jump", () => {
  const parts = pageParts(
    sessionMessages(view([tool("a", "r1")], [card("first", "r1", published(false))])),
  );
  expect(parts[0]).not.toHaveProperty("laterId");
  const { container } = render(<PageLine card={parts[0]!.card} />);
  expect(container.querySelector("[data-page-state]")?.getAttribute("data-page-state")).toBe(
    "superseded",
  );
  expect(container.querySelector("button")).toBeNull();
});

test("a run's change replaces that run's cards and no other's", () => {
  const pages = [card("first", "r1", published(false)), card("again", "r2", published(true))];
  const updated = withRunCards(pages, run("r1"), [card("first", "r1", { state: "stopped" })]);
  expect(updated.map(({ id, outcome }) => [id, outcome.state])).toEqual([
    ["again", "published"],
    ["first", "stopped"],
  ]);
  expect(withRunCards(pages, run("r2"), []).map(({ id }) => id)).toEqual(["first"]);
});

test("a conflict says only what the journal proves", () => {
  const { container } = render(
    <PageLine
      card={card("c", "r1", { state: "conflict", detail: "Page changed after submission" })}
    />,
  );
  expect(container.textContent).toContain(
    "Page Field card was not published: the Page changed before it saved. Nothing was overwritten.",
  );
  expect(container.textContent).not.toContain("another publish");
});

test("card text loses characters that hide or reorder it, and keeps its line breaks", () => {
  expect(visibleText("Field‮card​\u0007 one\ntwo")).toBe("Fieldcard one\ntwo");
});
