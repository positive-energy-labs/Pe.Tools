import { expect, test } from "vite-plus/test";
import { replyPreview, UNREAD_CHATS_SHOWN } from "@pe/agent-contracts";
import { type ChatReplyView, readReplies, replyBook, type Replies } from "../src/replies.ts";

type Run = ChatReplyView["runs"][number];
const done = (id: string, ordinal: number, at = 100): Run => ({
  id,
  ordinal,
  reply: { at, says: null },
});
const going = (id: string, ordinal: number): Run => ({ id, ordinal, reply: null });
const chat = (threadId: string, ...runs: Run[]): ChatReplyView => ({
  threadId,
  what: "Chat",
  url: null,
  runs,
});
const unread = (book: ReturnType<typeof replyBook>, replies: Replies) =>
  book.list(replies).replies.map(({ threadId, run }) => `${threadId}:${run}`);

// Review (31aa3915): a wall-clock watermark rejected replies whose end time fell at or before it.
// The read number is the engine's run number, so a clock change cannot hide a reply.
test("a reply whose end time runs backwards is still unread", () => {
  const book = replyBook();
  let replies = book.join({}, [chat("t", done("a", 1, 5_000))]);
  expect(unread(book, replies), "complete at first sight: read").toEqual([]);
  replies = book.join(replies, [chat("t", done("a", 1, 5_000), done("b", 2, 1_000))]);
  expect(unread(book, replies)).toEqual(["t:b"]);
});

// Review (bb09bfa2): read entries pruned by number raised the floor past a run still in flight.
// There is no pruning now: one number per chat, and the run in flight is above it.
test("a run in flight at first sight is unread when it completes, however much history it has", () => {
  const book = replyBook();
  const history = Array.from({ length: 65 }, (_, i) => done(`r${i + 1}`, i + 1));
  let replies = book.join({}, [chat("t", ...history, going("next", 66))]);
  expect(replies).toEqual({ t: 65 });
  replies = book.join(replies, [chat("t", ...history, done("next", 66))]);
  expect(unread(book, replies)).toEqual(["t:next"]);
});

test("reading moves the chat's number up, never down", () => {
  const replies = { t: 3 };
  expect(readReplies(replies, "t", 2)).toBeUndefined();
  expect(readReplies(replies, "t", 3)).toBeUndefined();
  expect(readReplies(replies, "t", 4)).toEqual({ t: 4 });
});

// Review (bb09bfa2): 4,000 unread replies made the Runs reading alone outgrow one frame. A reading
// carries at most one entry per chat and at most `UNREAD_CHATS_SHOWN` chats, plus the total.
test("past the shown limit the most recent unread chats are carried, with the total", () => {
  const book = replyBook();
  const ids = Array.from({ length: UNREAD_CHATS_SHOWN + 5 }, (_, i) => `c${i}`);
  let replies = book.join(
    {},
    ids.map((id) => chat(id)),
  );
  replies = book.join(
    replies,
    ids.map((id, i) => chat(id, done("a", 1, i), done("b", 2, 1_000 + i))),
  );
  const { replies: shown, unreadChats } = book.list(replies);
  expect(unreadChats).toBe(UNREAD_CHATS_SHOWN + 5);
  expect(shown).toHaveLength(UNREAD_CHATS_SHOWN);
  expect(shown.map(({ run }) => run)).toEqual(Array(UNREAD_CHATS_SHOWN).fill("b"));
  expect(shown[0]!.threadId, "oldest first, the five oldest wait").toBe("c5");
  replies = readReplies(replies, "c204", 2)!;
  expect(book.list(replies).replies[0]!.threadId, "reading one brings the next back").toBe("c4");
});

test("a preview cuts at the last space, and mid-token when one token fills the limit", () => {
  expect(replyPreview(`${"word ".repeat(70)}tail`)).toBe(`${"word ".repeat(56).trimEnd()}…`);
  const token = "x".repeat(400);
  expect(replyPreview(token)).toBe(`${"x".repeat(280)}…`);
});
