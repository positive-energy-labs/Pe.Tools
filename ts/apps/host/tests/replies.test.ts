import { expect, test } from "vite-plus/test";
import { joinReplies, READ_KEPT, readReplies, type Replies } from "../src/replies.ts";

const finished = (runs: [string, number][]) => [
  {
    threadId: "t",
    what: "Chat",
    url: null,
    runs: runs.map(([id, at]) => ({ id, at, says: null })),
  },
];

test("read entries past the cap are dropped oldest first and cannot join again; unread never are", () => {
  const runs = Array.from(
    { length: READ_KEPT + 2 },
    (_, i) => [`r${i}`, 100 + i] as [string, number],
  );
  let replies: Replies = joinReplies({}, finished(runs), 0);
  replies = readReplies(
    replies,
    "t",
    runs.slice(0, -1).map(([id]) => id),
  )!;
  const held = replies.t!;
  expect(Object.keys(held.unread)).toEqual([`r${READ_KEPT + 1}`]);
  expect(Object.keys(held.read)).toHaveLength(READ_KEPT);
  expect(held.read).not.toHaveProperty("r0");
  expect(held.through).toBe(100);
  // The dropped run, seen complete again, stays read.
  expect(joinReplies(replies, finished(runs), 0)).toBe(replies);
});
