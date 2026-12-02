import { expect, test } from "vite-plus/test";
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
import { visibleText } from "./record-lines";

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

test("cards sit after their turn's last tool row in journal order, and an earlier one points on", () => {
  const messages = sessionMessages(
    view(
      [tool("a", "r1"), tool("b", "r1"), reply("c", "r1"), tool("d", "r2")],
      [
        card("first", "r1", published),
        card("refused", "r1", { state: "refused", phase: "check", detail: "bad" }),
        card("again", "r2", published),
        card("nowhere", "r9", published),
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

test("a turn with no tool row yet still shows its card, after its last row", () => {
  const messages = sessionMessages(
    view([reply("c", "r1")], [card("live", "r1", { state: "publishing" })]),
  );
  expect(messages.map(({ id }) => id)).toEqual(["c", "page:live"]);
});

test("card text loses characters that hide or reorder it, and keeps its line breaks", () => {
  expect(visibleText("Field‮card​\u0007 one\ntwo")).toBe("Fieldcard one\ntwo");
});
