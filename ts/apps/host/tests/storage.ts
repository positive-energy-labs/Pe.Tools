import type { ActionReceipt } from "@pe/host-contracts/agent";
import { canonicalRouteInput } from "@pe/host-contracts/agent";
import {
  closeAllSharedPeDbs,
  closeSharedPeDb,
  peDbSchema,
  sharedPeDb,
  type OpAttemptState,
} from "@pe/host-internal/sqlite";
import { sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { copyFileSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import {
  HostFacts,
  persistedReceiptSchema,
  projectReceipt,
  type PersistedReceipt,
} from "../src/host-facts.ts";

import { ledgerKind } from "../src/installed-pods.ts";
import { updateAdmissionKind } from "../src/update-reader.ts";

const { command, hostFact, kv, opAttempt } = peDbSchema;
const sha256 = (value: unknown) =>
  createHash("sha256").update(canonicalRouteInput(value)).digest("hex");
const ms = (at: string | undefined) => {
  const parsed = at ? Date.parse(at) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
};
function runRef(receipt: PersistedReceipt): string | null {
  const body = receipt.body;
  const run =
    body.kind === "action"
      ? body.value.caller.kind === "pea" && body.value.caller.run
      : "run" in body && body.run;
  return run && "thread" in run && "turn" in run ? `${run.thread}:${run.turn}` : null;
}
function seedAttemptState(step: ActionReceipt["steps"][number]): OpAttemptState {
  switch (step.state) {
    case "running":
      return step.dispatchedAt ? "dispatched" : "pending";
    case "failed":
    case "cancelled":
      return step.notDispatched && !step.dispatchedAt ? "refused" : step.state;
    case "unknown":
      return step.dispatchedAt ? "open" : "unknown";
    case "succeeded":
      return step.state;
  }
}

const journalFixture = (path: string) => stateFixture(dirname(path));
const updateFixture = (path: string) =>
  updateAdmissionKind.in(stateFixture(dirname(path)), basename(path));
export const ledgerFixture = (path: string) =>
  ledgerKind.in(stateFixture(dirname(path)), basename(path));
export const seedWorkFixture = (
  directory: string,
  work: { route: string; address: string; doc: unknown },
) =>
  sharedPeDb(join(directory, "pe.db")).write("test.seed-work", (tx) =>
    tx
      .insert(peDbSchema.subject)
      .values({
        kind: work.route,
        scopeKey: work.address,
        revision: 1,
        schemaVersion: 1,
        sink: "work",
        docJson: JSON.stringify(work.doc),
        updatedMs: Date.now(),
      })
      .run(),
  );
const peDbFixture = (directory: string) => sharedPeDb(join(directory, "pe.db"));
const hostFactsFixture = (directory: string) =>
  new HostFacts(() => peDbFixture(directory), Date.now);
async function seedJournal(
  directory: string,
  stored: readonly unknown[],
  mappings: readonly (readonly [string, string])[] = [],
  now = Date.now(),
) {
  const db = peDbFixture(directory);
  await db.write("test.seed-historical-journal", (tx) => {
    for (const [key, value] of mappings)
      tx.insert(kv).values({ ns: "opaque", key, value }).onConflictDoNothing().run();
    for (const raw of stored) {
      const row = persistedReceiptSchema.parse(raw);
      const receipt = projectReceipt(row);
      const json = JSON.stringify(raw);
      const run = runRef(row);
      const { seq } = tx
        .insert(hostFact)
        .values({ kind: "receipt", runRef: run, payloadJson: json, createdMs: now })
        .returning({ seq: hostFact.seq })
        .get();
      if (row.body.kind !== "action" || receipt.body.kind !== "action") continue;
      const value = receipt.body.value;
      const intent = row.body.value;
      const dispatched = value.steps
        .map((step) => ms(step.dispatchedAt))
        .filter((at): at is number => at !== null);
      const dispatchedMs = dispatched.length ? Math.min(...dispatched) : null;
      const state =
        (value.state === "failed" || value.state === "cancelled") &&
        value.notDispatched &&
        dispatchedMs === null
          ? "refused"
          : value.state;
      tx.insert(command)
        .values({
          id: value.id,
          receiptId: row.id,
          revision: row.revision,
          key: value.key,
          intentSha: sha256({ key: intent.key, target: intent.target, input: intent.input }),
          runRef: run,
          state,
          dispatchedMs,
          receiptJson: json,
          firstSeq: seq,
          createdMs: now,
          updatedMs: now,
        })
        .onConflictDoUpdate({
          target: command.id,
          set: {
            revision: row.revision,
            state,
            dispatchedMs: sql`coalesce(${command.dispatchedMs}, ${dispatchedMs})`,
            receiptJson: json,
            updatedMs: now,
          },
        })
        .run();
      const fence = "fence" in intent.target ? JSON.stringify(intent.target.fence) : null;
      for (const [ord, step] of value.steps.entries()) {
        if (step.kind !== "native") continue;
        const stepDispatchedMs = ms(step.dispatchedAt);
        const stepState = seedAttemptState(step);
        const evidenceSha =
          stepState === "succeeded" || stepState === "failed" || stepState === "cancelled"
            ? sha256({
                historicalSeed: true,
                commandId: value.id,
                stepId: step.id,
                state: stepState,
              })
            : null;
        tx.insert(opAttempt)
          .values({
            commandId: value.id,
            id: step.id,
            ord,
            kind: step.kind,
            opKey: step.key,
            incarnation: "past-host",
            openFence: fence,
            state: stepState,
            dispatchedMs: stepDispatchedMs,
            evidenceSha,
          })
          .onConflictDoUpdate({
            target: [opAttempt.commandId, opAttempt.id],
            set: {
              ord,
              state: stepState,
              evidenceSha,
              incarnation: sql`case when ${opAttempt.dispatchedMs} is null then 'past-host' else ${opAttempt.incarnation} end`,
              dispatchedMs: sql`coalesce(${opAttempt.dispatchedMs}, ${stepDispatchedMs})`,
            },
          })
          .run();
      }
    }
  });
  return db;
}
const journalDigest = (directory: string) => {
  const raw = peDbFixture(directory).raw;
  return JSON.stringify({
    commands: raw.prepare("SELECT id, revision, receipt_json FROM command ORDER BY id").all(),
    attempts: raw.prepare("SELECT * FROM op_attempt ORDER BY command_id, id").all(),
    facts: raw.prepare("SELECT seq, payload_json FROM host_fact ORDER BY seq").all(),
    mappings: raw.prepare("SELECT key, value FROM kv WHERE ns = 'opaque' ORDER BY key").all(),
  });
};
const storedAction = (directory: string, id: string) => {
  const row = peDbFixture(directory)
    .raw.prepare("SELECT receipt_json FROM command WHERE id = ?")
    .get(id) as { receipt_json: string } | undefined;
  return (
    row &&
    (JSON.parse(row.receipt_json) as { revision: number; body: { value: Record<string, unknown> } })
  );
};
const seedJournalEntries = (directory: string, entries: readonly unknown[]) => {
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
const snapshotPeDb = (directory: string, to: string) =>
  peDbFixture(directory).raw.prepare("VACUUM INTO ?").run(to);
const restorePeDb = (directory: string, from: string) => {
  const path = join(directory, "pe.db");
  closeSharedPeDb(path);
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
  copyFileSync(from, path);
};
async function removeTestRoot(directory: string) {
  closeAllSharedPeDbs();
  await rm(directory, { recursive: true, force: true });
}
