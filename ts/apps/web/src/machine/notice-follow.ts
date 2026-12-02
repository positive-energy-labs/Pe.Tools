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
  // Everything this surface has met, popped or not, so a row or reply that leaves the list and
  // comes back never pops twice.
  // ponytail: oldest forgotten past KNOWN; a long-lived surface could pop a very old row again.
  const known = new Set<string>();
  let baseline = true;
  return readings.subscribe(() => {
    const current = currentRegister(readings.read());
    if (!current) return;
    const rows = current.rows
      .filter((row) => row.delivery !== "quiet" && isUnseen(current, row))
      .sort((a, b) => Number(b.delivery === "ask") - Number(a.delivery === "ask"));
    const candidates = [
      ...rows.map((row) => ({ key: `${row.key}@${row.revision}`, row })),
      ...current.replies.map((reply) => ({ key: `${reply.threadId}#${reply.run}`, reply })),
    ];
    const pops = !baseline && current.delivery.tray === (surface === "tray");
    baseline = false;
    for (const candidate of candidates) {
      if (known.has(candidate.key)) continue;
      known.add(candidate.key);
      const thread = "row" in candidate ? candidate.row.threadId : candidate.reply.threadId;
      if (pops && !(thread && current.delivery.looking.includes(thread)))
        onDue("row" in candidate ? rowDue(candidate.row) : replyDue(candidate.reply));
    }
    for (const key of known) {
      if (known.size <= KNOWN) break;
      known.delete(key);
    }
  });
}

const KNOWN = 2_000;

/** A reply's card is keyed by chat plus run; reading it reads that run and nothing else. */
const replyDue = ({ threadId, run, at, what, says, url }: UnreadReply): Due => ({
  notice: {
    id: `thread:${threadId}#${run}`,
    revision: at,
    title: what,
    body: says ?? "",
    ...(url ? { href: url } : {}),
    act: { kind: "reply", threadId },
  },
  see: () => readReplies(threadId, [run]),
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
