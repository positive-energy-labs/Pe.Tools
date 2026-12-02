import type { MachineNotice, RegisterRow } from "@pe/agent-contracts";
import { peClient } from "#/host/pe-client";
import { shellReadings } from "#/host/resource-stream";
import { cardDue, currentRegister, markItem } from "#/navigation/notice-feed";

export function followNotices(surface: "tray" | "browser", onRow: (row: RegisterRow) => void) {
  const readings = shellReadings();
  let active = true;
  let running = false;
  let dirty = false;
  const drain = async () => {
    if (running) {
      dirty = true;
      return;
    }
    running = true;
    try {
      do {
        dirty = false;
        const current = currentRegister(readings.read());
        if (!active || !current || current.delivery.tray !== (surface === "tray")) return;
        const rows = current.rows
          .filter(
            (row) =>
              cardDue(current, row) &&
              (row.threadId === null || !current.delivery.looking.includes(row.threadId)),
          )
          .sort((a, b) => Number(b.delivery === "ask") - Number(a.delivery === "ask"))
          .slice(0, 200);
        if (!rows.length) return;
        const result = await peClient.call("places.put", {
          body: {
            kind: "see",
            mark: "delivered",
            reads: { Runs: current.basis },
            items: rows.map(markItem),
          },
        });
        if (active && result.kind === "committed") rows.forEach((row) => onRow(row));
      } while (active && dirty);
    } finally {
      running = false;
    }
  };
  const stop = readings.subscribe(() => void drain().catch(console.error));
  return () => {
    active = false;
    stop();
  };
}

/** The card's drawing input, built from a feed row; the host sends rows, never cards. */
export function cardOf(row: RegisterRow): MachineNotice {
  const act = row.act;
  const title =
    act?.kind === "reply"
      ? row.what
      : row.threadId !== null && row.key === "thread:" + row.threadId && row.group === "failed"
        ? `Pea stopped · ${row.what}`
        : `${row.what} · ${row.verb}`;
  return {
    // A chat's card is its run: two runs that end at the same moment are two cards. A press still
    // reads nothing of a chat run (`markSeen`), so the id never has to name a Register row.
    id: row.run ? `${row.key}#${row.run.id}` : row.key,
    revision: row.revision,
    title,
    body: row.says ?? "",
    ...(row.url ? { href: row.url } : {}),
    // A held act draws as a plain card: the person confirms a held send from its Activity row.
    ...(act?.kind === "reply" || act?.kind === "automatic-updates" ? { act } : {}),
  };
}
