import { expect, test } from "vite-plus/test";
import { sentenceOf } from "./sentence";

test("an empty Place asks for a tool after the document count", () => {
  const { parts } = sentenceOf({
    document: { state: "must", word: "Choose a document" },
    tool: null,
    open: 2,
    unwritten: 0,
    damage: null,
    pea: null,
  });
  expect(parts).toMatchObject([
    { kind: "slot", slot: { word: "Choose a document" } },
    { kind: "join", text: ", " },
    { kind: "mark", mark: { count: 2, word: "open" } },
    { kind: "join", text: ". " },
    { kind: "slot", slot: { word: "Which tool?" } },
  ]);
});
