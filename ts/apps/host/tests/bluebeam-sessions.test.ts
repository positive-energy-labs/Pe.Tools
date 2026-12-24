import { mkdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { shellActivity } from "@pe/host-contracts/agent";
import { expect, test } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { readBluebeamSessions } from "../src/bluebeam-sessions.ts";

const fromMs = 1_798_083_000_000;
const toMs = fromMs + 3_600_000;
const ticks = (ms: number) => BigInt(ms) * 10_000n + 621_355_968_000_000_000n;

function session(root: string, name: string) {
  const dir = join(root, "studio.bluebeam.com", name);
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "data.db"));
  db.exec(`
    CREATE TABLE "AttendeeCacheObject"("Self" integer, "UserID" integer primary key not null);
    CREATE TABLE "SessionDocumentCacheObject"("DocumentID" integer primary key not null, "Name" varchar(140));
    CREATE TABLE "ChatCacheObject"("ChatText" varchar(140), "DocumentID" integer,
      "HistoryID" integer primary key not null, "IconType" varchar(140), "PagePosition" varchar(140),
      "TimeStamp" bigint, "UserID" integer, "UserName" varchar(140));
    INSERT INTO AttendeeCacheObject VALUES (1, 7), (0, 8);
    INSERT INTO SessionDocumentCacheObject VALUES (40, 'Schedules.pdf');`);
  const add = db.prepare("INSERT INTO ChatCacheObject VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  return { dir, db, add };
}

test("reads every attendee's Studio actions in the window, with who, page and document", () => {
  const root = mkdtempSync(join(tmpdir(), "pe-bluebeam-"));
  const { db, add } = session(root, "111-222-333");
  add.run("Added Pen", 40, 1, "Ink", "10|465.2|142.2|0.22", ticks(fromMs + 1000), 7, "Me");
  add.run("Joined Session", -1, 2, null, "", ticks(fromMs + 500), 7, "Me");
  add.run("Added Callout", 99, 3, "Callout", "0|1|1|1", ticks(fromMs + 2000), 7, "Me");
  add.run("Added Cloud", 40, 4, "Cloud", "0|1|1|1", ticks(fromMs + 1500), 8, "Coworker");
  add.run("Added Line", 40, 5, "Line", "0|1|1|1", ticks(fromMs - 1), 7, "Me");
  add.run("Added Line", 40, 6, "Line", "0|1|1|1", ticks(toMs), 7, "Me");
  db.close();
  const stale = session(root, "old");
  stale.add.run("Added Pen", 40, 1, "Ink", "0|1", ticks(fromMs + 1000), 7, "Me");
  stale.db.close();
  utimesSync(join(stale.dir, "data.db"), new Date(fromMs - 1), new Date(fromMs - 1));

  const { state, rows } = readBluebeamSessions(root, fromMs, toMs);
  expect(state).toBe("read");
  expect(rows).toEqual([
    {
      source: "bluebeam",
      at: fromMs + 500,
      id: "111-222-333:2",
      session: "111-222-333",
      by: { name: "Me", self: true },
      text: "Joined Session",
      markup: null,
      document: null,
      page: null,
    },
    {
      source: "bluebeam",
      at: fromMs + 1000,
      id: "111-222-333:1",
      session: "111-222-333",
      by: { name: "Me", self: true },
      text: "Added Pen",
      markup: "Ink",
      document: { id: 40, name: "Schedules.pdf" },
      page: 11,
    },
    {
      source: "bluebeam",
      at: fromMs + 1500,
      id: "111-222-333:4",
      session: "111-222-333",
      by: { name: "Coworker", self: false },
      text: "Added Cloud",
      markup: "Cloud",
      document: { id: 40, name: "Schedules.pdf" },
      page: 1,
    },
    {
      source: "bluebeam",
      at: fromMs + 2000,
      id: "111-222-333:3",
      session: "111-222-333",
      by: { name: "Me", self: true },
      text: "Added Callout",
      markup: "Callout",
      document: { id: 99, name: null },
      page: 1,
    },
  ]);
  const row = shellActivity.data.shape.rows.element;
  for (const value of rows) expect(row.parse(value)).toEqual(value);
});

test("says absent without Bluebeam and unreadable for a file that is not its database", () => {
  const root = mkdtempSync(join(tmpdir(), "pe-bluebeam-"));
  expect(readBluebeamSessions(undefined, fromMs, toMs)).toEqual({ state: "absent", rows: [] });
  expect(readBluebeamSessions(root, fromMs, toMs)).toEqual({ state: "absent", rows: [] });
  const { db } = session(root, "broken");
  db.exec("DROP TABLE ChatCacheObject");
  db.close();
  expect(readBluebeamSessions(root, 0, toMs)).toEqual({ state: "unreadable", rows: [] });
});
