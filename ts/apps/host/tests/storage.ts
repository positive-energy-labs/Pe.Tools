import { basename, dirname, join } from "node:path";
import {
  closeAllSharedPeDbs,
  closeSharedPeDb,
  peDbRouteDocumentStore,
  sharedPeDb,
} from "@pe/host-internal/sqlite";
import { rm } from "node:fs/promises";
import { copyFileSync, rmSync } from "node:fs";
import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { ActionJournal } from "../src/action-journal.ts";
import { HostFacts } from "../src/host-facts.ts";
import { writeJournal } from "../src/journal-rows.ts";
import { persistedReceiptSchema, projectReceipt } from "@pe/agent-contracts";
import { updateAdmissionKind } from "../src/update-reader.ts";
import { ledgerKind } from "../src/installed-pods.ts";

/** The state directory whose `pe.db` holds a test's action journal (`path` names a file in it). */
export const journalFixture = (path: string) => stateFixture(dirname(path));
export const updateFixture = (path: string) =>
  updateAdmissionKind.in(stateFixture(dirname(path)), basename(path));
export const ledgerFixture = (path: string) =>
  ledgerKind.in(stateFixture(dirname(path)), basename(path));
/** Work over a `pe.db` in `directory` (one shared handle per path, as the host holds). */
export const workStoreFixture = (directory: string) =>
  peDbRouteDocumentStore(() => sharedPeDb(join(directory, "pe.db")));
/** The `pe.db` a test state directory holds (the same handle the journal and Work store use). */
export const peDbFixture = (directory: string) => sharedPeDb(join(directory, "pe.db"));
/** A read-side journal over a test directory's `pe.db`, as a restarted host would load it. */
export const journalReader = (directory: string) =>
  new ActionJournal(() => peDbFixture(directory), stateFixture(directory), Date.now);
/** The publication order a test directory's `pe.db` holds. */
export const hostFactsFixture = (directory: string) =>
  new HostFacts(() => peDbFixture(directory), Date.now);
/** Seed a test directory's `pe.db` with stored receipts (persisted form) and opaque-id mappings, as a past host left them. */
export async function seedJournal(
  directory: string,
  stored: readonly unknown[],
  mappings: readonly (readonly [string, string])[] = [],
) {
  const db = peDbFixture(directory);
  await writeJournal(db, {
    mappings,
    receipts: stored.map((value) => ({
      receipt: projectReceipt(persistedReceiptSchema.parse(value)),
      stored: value,
    })),
    incarnation: "past-host",
    now: Date.now(),
  });
  return db;
}
/** Everything the journal committed, as text: equal digests mean no write happened between them. */
export const journalDigest = (directory: string) => {
  const raw = peDbFixture(directory).raw;
  return JSON.stringify({
    commands: raw.prepare("SELECT id, revision, receipt_json FROM command ORDER BY id").all(),
    attempts: raw.prepare("SELECT * FROM op_attempt ORDER BY command_id, id").all(),
    facts: raw.prepare("SELECT seq, payload_json FROM host_fact ORDER BY seq").all(),
    mappings: raw.prepare("SELECT key, value FROM kv WHERE ns = 'opaque' ORDER BY key").all(),
  });
};
/** The newest stored receipt of one action, as the journal wrote it. */
export const storedAction = (directory: string, id: string) => {
  const row = peDbFixture(directory)
    .raw.prepare("SELECT receipt_json FROM command WHERE id = ?")
    .get(id) as { receipt_json: string } | undefined;
  return (
    row &&
    (JSON.parse(row.receipt_json) as { revision: number; body: { value: Record<string, unknown> } })
  );
};
/** Seed from journal-shaped entries (`{ mapping }` / `{ receipt }`, objects or JSON text); a `{ version }` header is ignored. */
export const seedJournalEntries = (directory: string, entries: readonly unknown[]) => {
  const parsed = entries.map((entry) =>
    typeof entry === "string"
      ? (JSON.parse(entry) as Record<string, unknown>)
      : (entry as Record<string, unknown>),
  );
  return seedJournal(
    directory,
    parsed.flatMap((entry) => ("receipt" in entry ? [entry.receipt] : [])),
    parsed.flatMap((entry) => ("mapping" in entry ? [entry.mapping as [string, string]] : [])),
  );
};
/** Copy a test directory's `pe.db` as it stands (a consistent snapshot, as a crash would leave it). */
export const snapshotPeDb = (directory: string, to: string) =>
  peDbFixture(directory).raw.prepare("VACUUM INTO ?").run(to);
/** Crash a test directory's `pe.db` back to a snapshot: the live handle is dropped, the next open reads it. */
export const restorePeDb = (directory: string, from: string) => {
  const path = join(directory, "pe.db");
  closeSharedPeDb(path);
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
  copyFileSync(from, path);
};
/** Close every shared `pe.db` handle, then remove a test's temp root (Windows refuses `EBUSY` otherwise). */
export async function removeTestRoot(directory: string) {
  closeAllSharedPeDbs();
  await rm(directory, { recursive: true, force: true, maxRetries: 3 });
}
