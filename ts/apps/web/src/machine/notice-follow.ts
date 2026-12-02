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
  // Exactly the candidates in the last list, popped or not: bounded by that list, and an identical
  // reading pops nothing. A candidate is forgotten only when it leaves the list.
  let known: ReadonlySet<string> | undefined;
  return readings.subscribe(() => {
    const current = currentRegister(readings.read());
    if (!current) return;
    const rows = current.rows
      .filter((row) => row.delivery !== "quiet" && isUnseen(current, row))
      .sort((a, b) => Number(b.delivery === "ask") - Number(a.delivery === "ask"));
    const candidates = [
      ...rows.map((row) => ({ key: `${row.key}@${row.revision}`, row })),
      ...current.replies.map((reply) => ({ key: `${reply.threadId}#${reply.ordinal}`, reply })),
    ];
    const before = known;
    known = new Set(candidates.map(({ key }) => key));
    if (!before || current.delivery.tray !== (surface === "tray")) return;
    for (const candidate of candidates) {
      if (before.has(candidate.key)) continue;
      const thread = "row" in candidate ? candidate.row.threadId : candidate.reply.threadId;
      if (!(thread && current.delivery.looking.includes(thread)))
        onDue("row" in candidate ? rowDue(candidate.row) : replyDue(candidate.reply));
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
