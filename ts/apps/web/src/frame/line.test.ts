import { expect, test } from "vite-plus/test";
import { line, LINE_START, type LineEvent, type LineState } from "./line";

const after = (state: LineState, ...events: LineEvent[]) => events.reduce(line, state);
const find: LineEvent = { kind: "find-open" };
const picker: LineEvent = { kind: "slot", slot: "tool", refusal: null };

test.each([
  ["Find", find],
  ["a picker", picker],
])("a landed address closes %s held open since the navigation began", (_, open) => {
  const from = after(LINE_START, open);
  expect(after(from, { kind: "address", from })).toEqual(LINE_START);
});

test.each([
  ["Find opened", LINE_START, [find]],
  ["a picker opened", LINE_START, [picker]],
  ["Find opened over a picker", after(LINE_START, picker), [find]],
  ["Find reopened", after(LINE_START, find), [{ kind: "find-close" }, find]],
  ["a picker reopened", after(LINE_START, picker), [picker, picker]],
] as [string, LineState, LineEvent[]][])(
  "a landed address keeps %s after the navigation began",
  (_, from, events) => {
    const open = after(from, ...events);
    expect(after(open, { kind: "address", from })).toBe(open);
  },
);
