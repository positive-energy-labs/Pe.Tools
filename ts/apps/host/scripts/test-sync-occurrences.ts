// Called by SyncHistoryTests on a fresh, fully drained C# writer directory.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyEmbeddedMigrations,
  openSqliteDatabase,
  PE_DB_MIGRATIONS,
  peDbSchema,
} from "@pe/host-internal/sqlite";
import { hostEventSchema, importOccurrences, occurrenceSchema } from "../src/host-facts.ts";

const folder = process.argv[2]!;
const records = readdirSync(folder)
  .sort()
  .map((file) => occurrenceSchema.parse(JSON.parse(readFileSync(join(folder, file), "utf8"))));
const store = openSqliteDatabase({ path: ":memory:" });
try {
  applyEmbeddedMigrations(store.raw, PE_DB_MIGRATIONS);
  store.db.transaction((tx) =>
    importOccurrences(
      tx,
      records,
      records.map((entry) => entry.Id),
      Date.now(),
    ),
  );
  const events = store.db
    .select()
    .from(peDbSchema.hostFact)
    .orderBy(peDbSchema.hostFact.seq)
    .all()
    .map((row) => hostEventSchema.parse(JSON.parse(row.payloadJson)));
  const syncs = events.map((event) => {
    assert(event.kind === "document-lifecycle" && event.action === "document-sync" && event.native);
    return event.native;
  });
  assert.deepEqual(
    syncs.map((entry) => entry.Outcome),
    ["failed", "cancelled", "succeeded"],
  );
  assert.deepEqual(syncs, records);
  assert.equal(syncs[2]!.Fence?.OpenId, "opening");
} finally {
  store.close();
}
