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

type Run = { id: string; ordinal: number; reply: { at: number; says: string | null } | null };
/** A chat as a projection sees it: its title, address and every run the engine holds for it. */
export type ChatReplyView = {
  threadId: string;
  what: string;
  url: string | null;
  /**
   * `reply` once the run completed with Pea's words; `says` is their opening (`replyPreview`).
   * Null: the chat is in the roster but the host holds no view of it now, so it keeps its last.
   */
  runs: readonly Run[] | null;
};
type Seen = ChatReplyView & { runs: readonly Run[] };

/** The chat's highest-numbered run that completed with a reply. */
const latestReply = (chat: Seen | undefined) =>
  chat?.runs.reduce<Run | undefined>(
    (latest, run) => (run.reply && (!latest || run.ordinal > latest.ordinal) ? run : latest),
    undefined,
  );

/**
 * The latest view of each chat in the roster, and what is unread from it. A chat met for the first
 * time is read through its latest completed reply, so its history never floods in; a run then in
 * flight has the highest number and is unread when it completes. A chat missing from the roster is
 * left out of the unread chats and their count but keeps its read number, so a chat the roster
 * drops for a moment comes back exactly as read as it was.
 */
export function replyBook() {
  const chats = new Map<string, Seen>();
  let met = false;
  return {
    /**
     * Takes the whole chat roster, each chat's view loaded at least once (`pe-services.ts`);
     * returns `replies` itself unless a chat was met for the first time.
     */
    join(replies: Replies, roster: readonly ChatReplyView[]): Replies {
      met = true;
      const present = new Set(roster.map(({ threadId }) => threadId));
      for (const id of chats.keys()) if (!present.has(id)) chats.delete(id);
      let next = replies;
      for (const chat of roster) {
        if (!chat.runs) continue;
        const seen = { ...chat, runs: chat.runs };
        chats.set(chat.threadId, seen);
        if (!Object.hasOwn(next, chat.threadId))
          next = { ...next, [chat.threadId]: latestReply(seen)?.ordinal ?? 0 };
      }
      return next;
    },
    /**
     * The most recent unread chats, oldest first, and how many chats are unread in all: null until
     * the roster and every chat's view have been read once, so a surface's baseline is complete.
     * A restored reply outside the first `UNREAD_CHATS_SHOWN` may still pop once when it enters
     * the list later; accepted.
     */
    list(replies: Replies): { replies: UnreadReply[]; unreadChats: number | null } {
      const unread = [...chats.values()].flatMap((chat): UnreadReply[] => {
        const run = latestReply(chat);
        const through = replies[chat.threadId];
        if (!run?.reply || through === undefined || run.ordinal <= through) return [];
        const { threadId, what, url } = chat;
        const { at, says } = run.reply;
        return [{ threadId, run: run.id, ordinal: run.ordinal, at, what, says, url }];
      });
      unread.sort((a, b) => a.at - b.at || a.threadId.localeCompare(b.threadId));
      return {
        replies: unread.slice(-UNREAD_CHATS_SHOWN),
        unreadChats: met ? unread.length : null,
      };
    },
    /**
     * Reads `chat` through run `through`, held to its latest completed reply: whatever the caller
     * names, the number never passes a reply the engine has. Undefined when nothing changes.
     */
    read(replies: Replies, chat: string, through: number): Replies | undefined {
      const latest = latestReply(chats.get(chat))?.ordinal;
      if (latest === undefined) return undefined;
      const to = Math.min(through, latest);
      return (replies[chat] ?? -1) >= to ? undefined : { ...replies, [chat]: to };
    },
  };
}
