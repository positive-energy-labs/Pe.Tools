import type { MachineNotice, RegisterRow } from "@pe/host-contracts/agent";
import { shellReadings } from "#/work/host-reading";
import { currentRegister, isUnseen, markSeen } from "#/navigation/notice-feed";

/** A pop-up's card, and what reading it means to the host. */
export type Due = { notice: MachineNotice; see: () => Promise<unknown> };

export function followNotices(surface: "tray" | "browser", onDue: (due: Due) => void) {
  const readings = shellReadings();
  // Rows: exactly the candidates in the last list, popped or not, so an identical reading pops
  // nothing; a row is forgotten only when it leaves the list.
  let known: ReadonlySet<string> | undefined;
  return readings.subscribe(() => {
    const current = currentRegister(readings.read());
    if (!current) return;
    const rows = current.rows
      .filter((row) => row.delivery !== "quiet" && isUnseen(current, row))
      .sort((a, b) => Number(b.delivery === "ask") - Number(a.delivery === "ask"));
    const before = known;
    known = new Set(rows.map((row) => `${row.key}@${row.revision}`));
    if (current.delivery.tray !== (surface === "tray")) return;
    if (!before) return;
    for (const row of rows) {
      if (
        !before.has(`${row.key}@${row.revision}`) &&
        !(row.threadId && current.delivery.looking.includes(row.threadId))
      )
        onDue(rowDue(row));
    }
  });
}

const rowDue = (row: RegisterRow): Due => ({ notice: cardOf(row), see: () => markSeen(row) });

/** The card's drawing input, built from a feed row; the host sends rows, never cards. */
function cardOf(row: RegisterRow): MachineNotice {
  const act = row.act;
  return {
    id: row.key,
    revision: row.revision,
    title: `${row.what} · ${row.verb}`,
    body: row.says ?? "",
    ...(row.url ? { href: row.url } : {}),
    // A held act draws as a plain card: the person confirms a held send from its Activity row.
    ...(act?.kind === "automatic-updates" ? { act } : {}),
  };
}
