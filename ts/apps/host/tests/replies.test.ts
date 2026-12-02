import { expect, test } from "vite-plus/test";
import {
  type ChatReplyView,
  mergeReplies,
  READ_KEPT,
  readReplies,
  reconcileReplies,
  type Replies,
} from "../src/replies.ts";

type Run = ChatReplyView["runs"][number];
const done = (id: string, ordinal: number, at = 100): Run => ({
  id,
  ordinal,
  reply: { at, says: null },
});
const going = (id: string, ordinal: number): Run => ({ id, ordinal, reply: null });
const chat = (...runs: Run[]): ChatReplyView[] => [
  { threadId: "t", what: "Chat", url: null, runs },
];
const unread = (replies: Replies) => Object.keys(replies.t?.unread ?? {});

test("read entries past the cap are dropped lowest-numbered first and cannot join again; unread never are", () => {
  const runs = Array.from({ length: READ_KEPT + 2 }, (_, i) => done(`r${i}`, i + 1));
  let replies = reconcileReplies(reconcileReplies({}, chat()), chat(...runs));
  replies = readReplies(
    replies,
    "t",
    runs.slice(0, -1).map(({ id }) => id),
  )!;
  const held = replies.t!;
  expect(Object.keys(held.unread)).toEqual([`r${READ_KEPT + 1}`]);
  expect(Object.keys(held.read)).toHaveLength(READ_KEPT);
  expect(held.read).not.toHaveProperty("r0");
  expect(held.through).toBe(1);
  // The dropped run, seen complete again, stays read.
  expect(reconcileReplies(replies, chat(...runs))).toBe(replies);
});

// Review (31aa3915): a wall-clock watermark rejected replies whose end time fell at or before it.
// Membership now goes by run number, so the clock cannot hide a reply.
test("a reply whose end time runs backwards, or equals the first sight, still joins", () => {
  let replies = reconcileReplies({}, chat(done("a", 1, 5_000)));
  expect(unread(replies), "complete at first sight: read").toEqual([]);
  replies = reconcileReplies(replies, chat(done("a", 1, 5_000), done("b", 2, 1_000)));
  replies = reconcileReplies(
    replies,
    chat(done("a", 1, 5_000), done("b", 2, 1_000), done("c", 3, 5_000)),
  );
  expect(unread(replies)).toEqual(["b", "c"]);
});

// Review (31aa3915): a run in flight when the host first met its chat was shut out for good.
test("a run in flight at first sight joins when it completes", () => {
  let replies = reconcileReplies({}, chat(done("a", 1), going("b", 2)));
  expect(unread(replies)).toEqual([]);
  replies = reconcileReplies(replies, chat(done("a", 1), done("b", 2)));
  expect(unread(replies)).toEqual(["b"]);
});

// Review (31aa3915): a rolled-back run stayed unread with nothing left to open.
test("a run the engine no longer holds leaves the unread set", () => {
  let replies = reconcileReplies({}, chat());
  replies = reconcileReplies(replies, chat(done("a", 1), done("b", 2)));
  expect(unread(replies)).toEqual(["a", "b"]);
  replies = reconcileReplies(replies, chat(done("a", 1)));
  expect(unread(replies)).toEqual(["a"]);
});

test("two writers merge so read anywhere is read and no unread reply is lost", () => {
  const met = reconcileReplies({}, chat());
  const both = reconcileReplies(met, chat(done("a", 1), done("b", 2)));
  const left = readReplies(both, "t", ["a"])!;
  const right = reconcileReplies(both, chat(done("a", 1), done("b", 2), done("c", 3)));
  const merged = mergeReplies(left, right);
  expect(unread(merged)).toEqual(["b", "c"]);
  expect(Object.keys(merged.t!.read)).toEqual(["a"]);
});
