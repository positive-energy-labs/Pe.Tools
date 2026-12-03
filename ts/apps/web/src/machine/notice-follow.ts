import type { MachineNotice, RegisterRow, UnreadReply } from "@pe/agent-contracts";
import { shellReadings } from "#/host/resource-stream";
import { currentRegister, isUnseen, markSeen, readReplies } from "#/navigation/notice-feed";

/** A pop-up's card, and what reading it means to the host. */
export type Due = { notice: MachineNotice; see: () => Promise<unknown> };

/**
 * Pop-ups are a courtesy over the host's unread record (owner ruling 2026-12-02, option A). A
 * surface pops a card for each unread reply, or row not yet read, that appears while it is
 * connected; whatever was already there when it connected is its baseline and never pops. A missed
 * pop-up loses nothing, because the reply stays unread, and two surfaces may each pop the same reply
 * once. The tray pops while it runs and the browser otherwise; a chat someone is looking at pops
 * nothing. This writes nothing to the host.
 */
export function followNotices(surface: "tray" | "browser", onDue: (due: Due) => void) {
  const readings = shellReadings();
  // Rows: exactly the candidates in the last list, popped or not, so an identical reading pops
  // nothing; a row is forgotten only when it leaves the list.
  let known: ReadonlySet<string> | undefined;
  // Replies: the highest run this surface has seen of each chat, kept when a chat leaves the list
  // (read, or outside the newest shown) so it never pops again for that run. Unset until the host
  // has read the chat roster: that first reading is the baseline and pops nothing.
  let ordinals: Map<string, number> | undefined;
  return readings.subscribe(() => {
    const current = currentRegister(readings.read());
    if (!current) return;
    const rows = current.rows
      .filter((row) => row.delivery !== "quiet" && isUnseen(current, row))
      .sort((a, b) => Number(b.delivery === "ask") - Number(a.delivery === "ask"));
    const before = known;
    known = new Set(rows.map((row) => `${row.key}@${row.revision}`));
    const baseline = ordinals === undefined;
    if (current.unreadChats !== null) ordinals ??= new Map();
    const replies = current.replies.filter(({ threadId, ordinal }) => {
      const seen = ordinals?.get(threadId);
      if (seen !== undefined && seen >= ordinal) return false;
      ordinals?.set(threadId, ordinal);
      return !baseline;
    });
    if (current.delivery.tray !== (surface === "tray")) return;
    const due = [
      ...(before ? rows.filter((row) => !before.has(`${row.key}@${row.revision}`)) : []),
      ...replies,
    ];
    for (const candidate of due) {
      const thread = candidate.threadId;
      if (!(thread && current.delivery.looking.includes(thread)))
        onDue("ordinal" in candidate ? replyDue(candidate) : rowDue(candidate));
    }
  });
}

/** A reply's card is keyed by chat plus run; reading it reads the chat through that run. */
const replyDue = ({ threadId, run, ordinal, at, what, says, url }: UnreadReply): Due => ({
  notice: {
    id: `thread:${threadId}#${run}`,
    revision: at,
    title: what,
    body: says ?? "",
    ...(url ? { href: url } : {}),
    act: { kind: "reply", threadId },
  },
  see: () => readReplies(threadId, ordinal),
});

const rowDue = (row: RegisterRow): Due => ({ notice: cardOf(row), see: () => markSeen(row) });

/** The card's drawing input, built from a feed row; the host sends rows, never cards. */
export function cardOf(row: RegisterRow): MachineNotice {
  const act = row.act;
  const title =
    row.threadId !== null && row.key === "thread:" + row.threadId && row.group === "failed"
      ? `Pea stopped · ${row.what}`
      : `${row.what} · ${row.verb}`;
  return {
    id: row.key,
    revision: row.revision,
    title,
    body: row.says ?? "",
    ...(row.url ? { href: row.url } : {}),
    // A held act draws as a plain card: the person confirms a held send from its Activity row.
    ...(act?.kind === "automatic-updates" ? { act } : {}),
  };
}
