import type { MachineNotice, RegisterRow } from "@pe/host-contracts/agent";
import { subscribeShellCut } from "#/host/environment-state";
import { currentRegister, isUnseen, markSeen } from "#/navigation/notice-feed";

export type Due = { notice: MachineNotice; see: () => Promise<unknown> };

export function followNotices(surface: "tray" | "browser", onDue: (due: Due) => void) {
  let known: ReadonlySet<string> | undefined;
  return subscribeShellCut((cut) => {
    const current = currentRegister(cut);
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

function cardOf(row: RegisterRow): MachineNotice {
  const act = row.act;
  return {
    id: row.key,
    revision: row.revision,
    title: `${row.what} · ${row.verb}`,
    body: row.says ?? "",
    ...(row.url ? { href: row.url } : {}),
    ...(act?.kind === "automatic-updates" ? { act } : {}),
  };
}
