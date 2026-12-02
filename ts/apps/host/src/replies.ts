import type { UnreadReply } from "@pe/agent-contracts";
import { z } from "zod";

/**
 * One chat's replies the person has not opened (owner ruling 2026-12-02, option A). Membership
 * goes by the engine's own number for each run in its chat, never by a clock: a run joins `unread`
 * when the host sees it complete with a reply, and moves to `read` when the person opens the chat
 * at that reply or dismisses its card. Membership is a set, so the order replies complete in hides
 * none of them.
 */
const ordinal = z.int().nonnegative();
export const chatRepliesSchema = z.strictObject({
  /** Runs numbered at or below this never join: the highest number among dropped read entries. */
  through: ordinal,
  /** Run id to its number, and when its reply completed (epoch ms; orders the list, nothing else). */
  unread: z.record(z.string().min(1), z.strictObject({ ordinal, at: z.int().nonnegative() })),
  /** Run id to its number. */
  read: z.record(z.string().min(1), ordinal),
});
export type ChatReplies = z.infer<typeof chatRepliesSchema>;
export type Replies = Readonly<Record<string, ChatReplies>>;

/** Read replies kept per chat. Unread replies are never dropped. */
export const READ_KEPT = 64;

/** A chat as a projection sees it: its title, address and every run the engine holds for it. */
export type ChatReplyView = {
  threadId: string;
  what: string;
  url: string | null;
  /** `reply` once the run completed with one; `says` is its opening (`replyPreview`). */
  runs: readonly {
    id: string;
    ordinal: number;
    reply: { at: number; says: string | null } | null;
  }[];
};

/** Past `READ_KEPT` read entries the lowest-numbered go, and `through` rises so they cannot join. */
const capped = (held: ChatReplies): ChatReplies => {
  const newest = Object.entries(held.read).sort(([, a], [, b]) => b - a);
  const dropped = newest.slice(READ_KEPT).map(([, number]) => number);
  if (!dropped.length) return held;
  const read = Object.fromEntries(newest.slice(0, READ_KEPT));
  return { ...held, through: Math.max(held.through, ...dropped), read };
};

/**
 * Brings each projected chat's unread set up to what the engine holds. A chat met for the first
 * time takes the replies already complete as read, so its history never floods in, while a run
 * still in flight then joins when it completes. A run the engine no longer holds as a completed
 * reply (rolled back) leaves the unread set. Returns `replies` itself when nothing changed.
 */
export function reconcileReplies(replies: Replies, chats: readonly ChatReplyView[]): Replies {
  let next = replies;
  for (const { threadId, runs } of chats) {
    const replied = runs.flatMap(({ id, ordinal, reply }) =>
      reply ? [{ id, ordinal, at: reply.at }] : [],
    );
    const held = replies[threadId];
    if (!held) {
      const read = Object.fromEntries(replied.map(({ id, ordinal }) => [id, ordinal]));
      next = { ...next, [threadId]: capped({ through: 0, unread: {}, read }) };
      continue;
    }
    const current = new Set(replied.map(({ id }) => id));
    const kept = Object.entries(held.unread).filter(([id]) => current.has(id));
    const joined = replied.filter(
      ({ id, ordinal }) =>
        ordinal > held.through && !Object.hasOwn(held.unread, id) && !Object.hasOwn(held.read, id),
    );
    if (!joined.length && kept.length === Object.keys(held.unread).length) continue;
    const unread = Object.fromEntries([
      ...kept,
      ...joined.map(({ id, ordinal, at }) => [id, { ordinal, at }] as const),
    ]);
    next = { ...next, [threadId]: { ...held, unread } };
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
    /** Remembers what these chats say, then reconciles their unread sets. */
    join(replies: Replies, seen: readonly ChatReplyView[]) {
      for (const chat of seen) chats.set(chat.threadId, chat);
      return reconcileReplies(replies, seen);
    },
    /** Every unread reply, oldest first. */
    list: (replies: Replies): UnreadReply[] =>
      Object.entries(replies)
        .flatMap(([threadId, held]) =>
          Object.entries(held.unread).map(([run, { ordinal, at }]) => {
            const chat = chats.get(threadId);
            return {
              threadId,
              run,
              ordinal,
              at,
              what: chat?.what ?? "A chat",
              says: chat?.runs.find(({ id }) => id === run)?.reply?.says ?? null,
              url: chat?.url ?? null,
            };
          }),
        )
        .sort((a, b) => a.at - b.at || a.ordinal - b.ordinal)
        .map(({ ordinal: _ordinal, ...reply }) => reply),
  };
}

/**
 * The named runs of one chat leave its unread set. Returns undefined when none of them was unread.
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
    read[run] = unread[run]?.ordinal ?? 0;
    delete unread[run];
  }
  return { ...replies, [chat]: capped({ through: held.through, unread, read }) };
}

/**
 * Two writers' read state as one: read anywhere is read, unread anywhere and read nowhere is
 * unread. Reading only ever grows, so the merge never loses a read or an unread reply.
 */
export function mergeReplies(a: Replies, b: Replies): Replies {
  const merged: Record<string, ChatReplies> = { ...a, ...b };
  for (const chat of Object.keys(a)) {
    const left = a[chat];
    const right = b[chat];
    if (!left || !right) continue;
    const read = { ...left.read, ...right.read };
    const unread = Object.fromEntries(
      [...Object.entries(left.unread), ...Object.entries(right.unread)].filter(
        ([id]) => !Object.hasOwn(read, id),
      ),
    );
    merged[chat] = capped({ through: Math.max(left.through, right.through), unread, read });
  }
  return merged;
}
