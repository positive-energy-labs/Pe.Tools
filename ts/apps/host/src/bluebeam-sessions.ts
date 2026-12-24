import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { osLocalAppDataRoot } from "./desktop-config.ts";

const ticksAtUnixEpoch = 621_355_968_000_000_000n;
const ticks = (ms: number) => BigInt(ms) * 10_000n + ticksAtUnixEpoch;

const history = `
select h.HistoryID as id,
  (h.TimeStamp - ${ticksAtUnixEpoch}) / 10000 as at,
  h.ChatText as text,
  h.IconType as markup,
  h.DocumentID as documentId,
  d.Name as name,
  h.PagePosition as position,
  h.UserName as name_by,
  coalesce(a.Self, 0) as self
from ChatCacheObject h
left join AttendeeCacheObject a on a.UserID = h.UserID
left join SessionDocumentCacheObject d on d.DocumentID = h.DocumentID
where h.TimeStamp >= ? and h.TimeStamp < ?
order by h.TimeStamp, h.HistoryID`;

type BluebeamRow = {
  source: "bluebeam";
  at: number;
  id: string;
  session: string;
  by: { name: string | null; self: boolean };
  text: string;
  markup: string | null;
  document: { id: number; name: string | null } | null;
  page: number | null;
};

const folders = (path: string) => {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
};

const text = (value: unknown, max: number) =>
  typeof value === "string" && value ? value.slice(0, max) : null;

function page(position: unknown) {
  const index = typeof position === "string" && /^\d+\|/.test(position) && parseInt(position);
  return typeof index === "number" && index < 1_000_000 ? index + 1 : null;
}

export function bluebeamSessionsRoot() {
  const local = osLocalAppDataRoot();
  return local ? join(local, "Revu", "data", "Sessions") : undefined;
}

export function readBluebeamSessions(root: string | undefined, fromMs: number, toMs: number) {
  const rows: BluebeamRow[] = [];
  let state: "absent" | "read" | "unreadable" = "absent";
  if (!root) return { state, rows };
  for (const server of folders(root))
    for (const session of folders(join(root, server))) {
      const path = join(root, server, session, "data.db");
      const modified = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
      if (modified === undefined) continue;
      if (state === "absent") state = "read";
      if (modified < fromMs) continue;
      try {
        const db = new DatabaseSync(path, { readOnly: true, timeout: 500 });
        try {
          for (const row of db.prepare(history).all(ticks(fromMs), ticks(toMs))) {
            const documentId = Number(row.documentId);
            rows.push({
              source: "bluebeam",
              at: Number(row.at),
              id: `${session}:${String(row.id)}`.slice(0, 128),
              session: session.slice(0, 64),
              by: { name: text(row.name_by, 128), self: row.self === 1 },
              text: text(row.text, 512) ?? "",
              markup: text(row.markup, 64),
              document:
                Number.isSafeInteger(documentId) && documentId > 0
                  ? { id: documentId, name: text(row.name, 512) }
                  : null,
              page: page(row.position),
            });
          }
        } finally {
          db.close();
        }
      } catch {
        state = "unreadable";
      }
    }
  return { state, rows };
}
