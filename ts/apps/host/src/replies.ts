import type { UnreadReply } from "@pe/agent-contracts";
import { z } from "zod";

/**
 * One chat's replies the person has not opened (owner ruling 2026-12-02, option A). Each entry is
 * a run id and when its reply completed. A run joins `unread` when the host first sees its reply
 * complete after `through`, and moves to `read` when the person opens the chat at that reply or
 * dismisses its card. Membership is a set, so the order replies complete in hides none of them.
 */
export const chatRepliesSchema = z.strictObject({
  /** Replies that completed at or before this time (epoch ms) never join. */
  through: z.int().nonnegative(),
  unread: z.record(z.string().min(1), z.int().nonnegative()),
  read: z.record(z.string().min(1), z.int().nonnegative()),
});
export type ChatReplies = z.infer<typeof chatRepliesSchema>;
export type Replies = Readonly<Record<string, ChatReplies>>;

/** Read replies kept per chat. Unread replies are never dropped. */
export const READ_KEPT = 64;

/** A chat as a projection sees it: its title, address and every reply it can see completed. */
export type ChatReplyView = {
  threadId: string;
  what: string;
  url: string | null;
  runs: readonly { id: string; at: number; says: string | null }[];
};

/**
 * Replies that completed since the person could last have seen them join their chat's unread set.
 * A chat met for the first time starts at `since`, the time this machine began keeping replies, so
 * its history before then never floods in. Returns `replies` itself when nothing joined.
 */
export function joinReplies(
  replies: Replies,
  chats: readonly ChatReplyView[],
  since: number,
): Replies {
  let next = replies;
  for (const { threadId, runs } of chats) {
    const held = replies[threadId] ?? { through: since, unread: {}, read: {} };
    const joined = runs.filter(
      ({ id, at }) =>
        at > held.through && !Object.hasOwn(held.unread, id) && !Object.hasOwn(held.read, id),
    );
    if (joined.length)
      next = {
        ...next,
        [threadId]: {
          ...held,
          unread: { ...held.unread, ...Object.fromEntries(joined.map(({ id, at }) => [id, at])) },
        },
      };
  }
  return next;
}

/**
 * The words each chat's latest projection gave its replies, so a reply reads the same between
 * projections, and the unread list built from them.
 */
export function replyBook() {
  const chats = new Map<string, ChatReplyView>();
  return {
    /** Remembers what these chats say, then joins their newly completed replies. */
    join(replies: Replies, seen: readonly ChatReplyView[], since: number) {
      for (const chat of seen) chats.set(chat.threadId, chat);
      return joinReplies(replies, seen, since);
    },
    /** Every unread reply, oldest first. */
    list: (replies: Replies): UnreadReply[] =>
      Object.entries(replies)
        .flatMap(([threadId, held]) =>
          Object.entries(held.unread).map(([run, at]) => {
            const chat = chats.get(threadId);
            return {
              threadId,
              run,
              at,
              what: chat?.what ?? "A chat",
              says: chat?.runs.find((candidate) => candidate.id === run)?.says ?? null,
              url: chat?.url ?? null,
            };
          }),
        )
        .sort((a, b) => a.at - b.at),
  };
}

/**
 * The named runs of one chat leave its unread set. Past `READ_KEPT` read entries the oldest go,
 * and `through` rises to the newest of them so they cannot join again.
 * ponytail: a reply the host has not yet seen complete and that completed before the 65th-newest
 * read one would then never join; keep more read entries if that is ever observed.
 * Returns undefined when none of the runs was unread.
 */
export function readReplies(
  replies: Replies,
  chat: string,
  runs: readonly string[],
): Replies | undefined {
  const held = replies[chat];
  const leaving = runs.filter((run) => held && Object.hasOwn(held.unread, run));
  if (!held || !leaving.length) return undefined;
  const unread = { ...held.unread };
  const read = { ...held.read };
  for (const run of leaving) {
    read[run] = unread[run] ?? 0;
    delete unread[run];
  }
  const newest = Object.entries(read).sort(([, a], [, b]) => b - a);
  const dropped = newest.slice(READ_KEPT).map(([, at]) => at);
  return {
    ...replies,
    [chat]: {
      through: Math.max(held.through, ...dropped),
      unread,
      read: Object.fromEntries(newest.slice(0, READ_KEPT)),
    },
  };
}
