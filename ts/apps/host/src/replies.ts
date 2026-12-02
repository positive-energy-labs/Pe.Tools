import { UNREAD_CHATS_SHOWN, type UnreadReply } from "@pe/agent-contracts";
import { z } from "zod";

/**
 * What the person has read of each chat: one number, the highest engine run they have read (owner
 * ruling 2026-12-02, option A, revised). A chat is unread while its latest completed reply's run is
 * above it; which reply, and its words, come from the engine's runs on each reading, never from here.
 * This holds because T3 runs a chat's runs one at a time and a run that starts gets a number above
 * every run started before it (t3 v0.1.13 `Orchestrator.ts`: `startNextQueuedRunOnce` returns while
 * any run is active, and a queued run that waited behind newer runs takes `nextRunOrdinal`). So
 * completions arrive in number order, and a rolled-back run simply stops being the latest.
 */
export const readThroughSchema = z.record(z.string().min(1), z.int().nonnegative());
export type Replies = Readonly<Record<string, number>>;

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

/** The chat's highest-numbered run that completed with a reply. */
const latestReply = ({ runs }: ChatReplyView) =>
  runs.reduce<ChatReplyView["runs"][number] | undefined>(
    (latest, run) => (run.reply && (!latest || run.ordinal > latest.ordinal) ? run : latest),
    undefined,
  );

/**
 * The latest projection of each chat, and what is unread from it. A chat met for the first time is
 * read through its latest completed reply, so its history never floods in; a run then in flight has
 * the highest number and is unread when it completes. A chat a projection omits keeps its last view.
 */
export function replyBook() {
  const chats = new Map<string, ChatReplyView>();
  return {
    /** Remembers these chats; returns `replies` itself unless a chat was met for the first time. */
    join(replies: Replies, seen: readonly ChatReplyView[]): Replies {
      let next = replies;
      for (const chat of seen) {
        chats.set(chat.threadId, chat);
        if (!Object.hasOwn(next, chat.threadId))
          next = { ...next, [chat.threadId]: latestReply(chat)?.ordinal ?? 0 };
      }
      return next;
    },
    /** The most recent unread chats, oldest first, and how many chats are unread in all. */
    list(replies: Replies): { replies: UnreadReply[]; unreadChats: number } {
      const unread = [...chats.values()].flatMap((chat): UnreadReply[] => {
        const run = latestReply(chat);
        const through = replies[chat.threadId];
        if (!run?.reply || through === undefined || run.ordinal <= through) return [];
        const { threadId, what, url } = chat;
        const { at, says } = run.reply;
        return [{ threadId, run: run.id, ordinal: run.ordinal, at, what, says, url }];
      });
      unread.sort((a, b) => a.at - b.at || a.threadId.localeCompare(b.threadId));
      return { replies: unread.slice(-UNREAD_CHATS_SHOWN), unreadChats: unread.length };
    },
  };
}

/** Reads `chat` through run `through`. Returns undefined when it was already read that far. */
export function readReplies(replies: Replies, chat: string, through: number): Replies | undefined {
  return (replies[chat] ?? -1) >= through ? undefined : { ...replies, [chat]: through };
}
