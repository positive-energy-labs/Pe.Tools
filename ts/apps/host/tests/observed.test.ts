import { activityObserveSchema, shellActivity } from "@pe/host-contracts/agent";
import { closeSharedPeDb, sharedPeDb } from "@pe/host-internal/sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { readObserved, storeObserved } from "../src/observed.ts";

const now = 1_798_083_000_000;
const row = shellActivity.data.shape.rows.element;

test("any source's dated rows are stored once and read back by time", ({ onTestFinished }) => {
  const path = join(mkdtempSync(join(tmpdir(), "pe-observed-")), "pe.db");
  const db = sharedPeDb(path);
  onTestFinished(() => closeSharedPeDb(path));
  const write = (body: unknown, at: number) =>
    db.transaction("test", (tx) => storeObserved(tx, activityObserveSchema.parse(body), at));
  const meeting = { id: "m1", at: now - 3_600_000, kind: "meeting", title: "Coordination" };
  write(
    {
      from: "zoom",
      rows: [
        { ...meeting, through: now - 1_800_000, data: { people: ["a@firm.example"] } },
        { id: "live", at: now - 60_000, through: null, kind: "call", title: "Standup", data: {} },
      ],
      covered: { fromMs: now - 86_400_000 },
      nextWithinMs: 60_000,
    },
    now,
  );
  write({ from: "zoom", rows: [{ ...meeting, through: now - 1_700_000, data: {} }] }, now);
  write({ from: "procore", rows: [{ ...meeting, through: null, data: {} }] }, now - 600_000);

  const read = readObserved(db.db, now - 7_200_000, now + 1, now);
  for (const each of read.rows) row.parse(each);
  expect(read.rows.map(({ from, id, through, end }) => [from, id, through, end])).toEqual([
    ["procore", "m1", now - 600_000, "unknown"],
    ["zoom", "live", now, "unknown"],
    ["zoom", "m1", now - 1_700_000, "ended"],
  ]);
  expect(read.coverage).toEqual([
    { from: "procore", syncedMs: now - 600_000, fromMs: null },
    { from: "zoom", syncedMs: now, fromMs: now - 86_400_000 },
  ]);
  expect(readObserved(db.db, now - 7_200_000, now + 1, now - 30_000).rows[1]).toMatchObject({
    id: "live",
    through: now - 30_000,
  });
  expect(readObserved(db.db, now - 1_000_000, now + 1, now).rows.map(({ id }) => id)).toEqual([
    "m1",
    "live",
  ]);
  write({ from: "zoom", rows: [] }, now + 3_600_000);
  const later = readObserved(db.db, now - 120_000, now + 7_200_000, now + 7_000_000);
  expect(later.rows.map(({ id, through, end }) => [id, through, end])).toEqual([
    ["live", now, "ended"],
  ]);
  expect(readObserved(db.db, now + 60_000, now + 7_200_000, now + 7_000_000).rows).toEqual([]);
  expect(activityObserveSchema.safeParse({ from: "Bad Name", rows: [] }).success).toBe(false);
});
