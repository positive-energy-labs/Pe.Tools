// Called by SyncHistoryTests on a fresh, fully drained C# writer directory.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { documentKeySchema } from "@pe/host-contracts/agent";
import { projectShellTimeline } from "../src/reads/shell-timeline.ts";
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
    ["failed", "cancelled", "succeeded", "skipped-zero-change"],
  );
  assert.deepEqual(syncs, records);
  assert.equal(syncs[2]!.Fence?.OpenId, "opening");
  const timeline = projectShellTimeline(
    documentKeySchema.parse(syncs[2]!.DocumentKey),
    [],
    events.map((event, i) => ({ seq: i + 1, at: syncs[i]!.At, event })),
    [],
    { root: dirname(folder), gap: null },
  );
  const selected = timeline.events.filter((e) => e.detail?.includes("Snapshot path "));
  assert.equal(selected.length, 1);
  const detail = selected[0]!.detail!;
  assert(detail.includes("Physical digest " + syncs[2]!.ContentId));
  assert(detail.includes("Snapshot SHA-256 " + syncs[2]!.Sha256));
  const path = detail.split("Snapshot path ")[1]!.split(" · ")[0]!;
  assert(path.endsWith(syncs[2]!.Sha256 + ".json.gz"));
  assert(statSync(path).isFile());
} finally {
  store.close();
}
