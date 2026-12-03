import type { RegisterRow } from "@pe/agent-contracts";
import { createShellState } from "../../../host/src/shell-state.ts";
import type { ChatReplyView } from "../../../host/src/replies.ts";

/** One engine run of a chat: its number, and the reply once it completed (`at` given). */
export const run = (
  id: string,
  ordinal: number,
  at?: number,
  says = `${id} finished.`,
): NonNullable<ChatReplyView["runs"]>[number] => ({
  id,
  ordinal,
  reply: at === undefined ? null : { at, says },
});

/** A chat as the host projects it. Publish it with no runs first: a chat's first sight takes the
 *  replies already complete as read, so only later completions are unread. */
export const chatView = (
  threadId: string,
  runs: ChatReplyView["runs"],
  what = "Pipes",
  url: string | null = `/pea?thread=${threadId}`,
): ChatReplyView => ({ threadId, what, url, runs });

/** A host with no projection yet; `replies` are read numbers restored from an earlier run. */
export function noticeRegister(replies: Record<string, number> = {}) {
  const shell = createShellState({
    incarnation: 1,
    initial: { places: { places: [] }, seen: {}, replies, selected: null, lineage: {} },
    persist() {},
  });
  return {
    ...shell,
    publish: (
      rows: RegisterRow[],
      tray: boolean,
      looking: string[] = [],
      chats?: ChatReplyView[],
    ) =>
      shell.project({
        rows,
        directory: [],
        delivery: { tray, looking },
        ...(chats ? { chats } : {}),
      }),
  };
}
