import { expect, test } from "vite-plus/test";
import { replyPreview, UNREAD_CHATS_SHOWN } from "@pe/agent-contracts";
import { type ChatReplyView, replyBook, type Replies } from "../src/replies.ts";

type Run = NonNullable<ChatReplyView["runs"]>[number];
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

// Review (7f7a2c3b): the reader named the number, so a caller could read past any reply.
test("reading moves the chat's number up, never down, and never past its latest reply", () => {
  const book = replyBook();
  const replies = book.join({}, [chat("t", done("a", 3), going("b", 4))]);
  expect(book.read(replies, "t", 2)).toBeUndefined();
  expect(book.read(replies, "t", 9), "held to run 3, already read").toBeUndefined();
  const later = book.join(replies, [chat("t", done("a", 3), done("b", 4))]);
  expect(book.read(later, "t", 9)).toEqual({ t: 4 });
  expect(book.read(later, "elsewhere", 1), "a chat the host has no view of").toBeUndefined();
});

// Reviews (7f7a2c3b, e0d6351e): a deleted chat stayed unread for good, and then dropping its read
// number let a brief gap in the roster clear or restore read state. A chat missing from the roster
// is left out of the unread chats and their count, and keeps its read number.
test("a chat missing from the roster drops out of the count and comes back as it was", () => {
  const book = replyBook();
  let replies = book.join({}, [chat("a"), chat("b")]);
  replies = book.join(replies, [chat("a", done("r", 1)), chat("b", done("r", 1))]);
  expect(book.list(replies).unreadChats).toBe(2);
  replies = book.join(replies, [chat("a", done("r", 1))]);
  expect(replies).toEqual({ a: 0, b: 0 });
  expect(unread(book, replies)).toEqual(["a:r"]);
  replies = book.join(replies, [chat("a", done("r", 1)), chat("b", done("r", 1))]);
  expect(book.list(replies).unreadChats, "b is back, still unread").toBe(2);
  // A chat still in the roster whose view the host lacks keeps its number and its last view.
  replies = book.join(replies, [{ ...chat("a"), runs: null }, chat("b", done("r", 1))]);
  expect(replies).toEqual({ a: 0, b: 0 });
  expect(book.list(replies).unreadChats).toBe(2);
});

test("the unread count is null until the roster is read, so no surface baselines before it", () => {
  const book = replyBook();
  expect(book.list({}).unreadChats).toBeNull();
  expect(book.list(book.join({}, [])).unreadChats).toBe(0);
});

// Review (bb09bfa2): 4,000 unread replies made the Runs reading alone outgrow one frame. A reading
// carries at most one entry per chat and at most `UNREAD_CHATS_SHOWN` chats, plus the total.
// Review (7f7a2c3b): a chat outside the shown chats could not be read; reading never needs it shown.
test("past the shown limit the most recent unread chats are carried, and any chat can be read", () => {
  const book = replyBook();
  const ids = Array.from({ length: UNREAD_CHATS_SHOWN + 1 }, (_, i) => `c${i}`);
  let replies = book.join(
    {},
    ids.map((id) => chat(id)),
  );
  replies = book.join(
    replies,
    ids.map((id, i) => chat(id, done("a", 1, i), done("b", 2, 1_000 + i))),
  );
  const { replies: shown, unreadChats } = book.list(replies);
  expect(unreadChats).toBe(UNREAD_CHATS_SHOWN + 1);
  expect(shown).toHaveLength(UNREAD_CHATS_SHOWN);
  expect(shown.map(({ run }) => run)).toEqual(Array(UNREAD_CHATS_SHOWN).fill("b"));
  expect(shown[0]!.threadId, "oldest first, the oldest waits").toBe("c1");
  replies = book.read(replies, "c0", 2)!;
  expect(book.list(replies).unreadChats, "the oldest, never shown, clears").toBe(
    UNREAD_CHATS_SHOWN,
  );
});

test("a preview is at most the limit with its ellipsis, cut at a space or mid-token", () => {
  const words = replyPreview(`${"word ".repeat(70)}tail`);
  expect(words).toBe(`${"word ".repeat(55).trimEnd()}…`);
  expect(words.length).toBeLessThanOrEqual(280);
  expect(replyPreview("x".repeat(400))).toBe(`${"x".repeat(279)}…`);
});
