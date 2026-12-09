import { createHash } from "node:crypto";
import {
  canonicalRouteInput,
  persistedReceiptSchema,
  projectReceipt,
  type ActionStep,
  type PersistedReceipt,
  type Receipt,
} from "@pe/agent-contracts";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import {
  nativeEvidenceSha,
  peDbSchema,
  type OpAttemptState,
  type PeDb,
  type PeDbConnection,
} from "@pe/host-internal/sqlite";
import { raiseFactFloor } from "./host-facts.ts";

const { command, hostFact, kv, opAttempt } = peDbSchema;
const bodyKind = sql<string>`json_extract(${hostFact.payloadJson}, '$.body.kind')`;
const receiptId = sql<string>`json_extract(${hostFact.payloadJson}, '$.id')`;

const sha256 = (value: unknown) =>
  createHash("sha256").update(canonicalRouteInput(value)).digest("hex");
const ms = (at: string | undefined) => {
  const parsed = at ? Date.parse(at) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
};

/** The T3 join key a Pea receipt names. */
function runRef(receipt: PersistedReceipt): string | null {
  const body = receipt.body;
  const run =
    body.kind === "action"
      ? body.value.caller.kind === "pea" && body.value.caller.run
      : "run" in body && body.run;
  return run && "thread" in run && "turn" in run ? `${run.thread}:${run.turn}` : null;
}

function attemptState(step: ActionStep): OpAttemptState {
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

function writeCommand(
  db: PeDbConnection,
  receipt: Extract<Receipt["body"], { kind: "action" }>["value"],
  intent: Extract<PersistedReceipt["body"], { kind: "action" }>["value"],
  id: string,
  revision: number,
  stored: string,
  run: string | null,
  seq: number,
  incarnation: string,
  now: number,
) {
  const dispatched = receipt.steps
    .map((step) => ms(step.dispatchedAt))
    .filter((at): at is number => at !== null);
  const dispatchedMs = dispatched.length ? Math.min(...dispatched) : null;
  const state =
    (receipt.state === "failed" || receipt.state === "cancelled") &&
    receipt.notDispatched &&
    dispatchedMs === null
      ? "refused"
      : receipt.state;
  db.insert(command)
    .values({
      id: receipt.id,
      receiptId: id,
      revision,
      key: receipt.key,
      intentSha: sha256({ key: intent.key, target: intent.target, input: intent.input }),
      runRef: run,
      state,
      dispatchedMs,
      receiptJson: stored,
      firstSeq: seq,
      createdMs: now,
      updatedMs: now,
    })
    .onConflictDoUpdate({
      target: command.id,
      set: {
        revision,
        state,
        dispatchedMs: sql`coalesce(${command.dispatchedMs}, ${dispatchedMs})`,
        receiptJson: stored,
        updatedMs: now,
      },
    })
    .run();

  const fence = "fence" in intent.target ? JSON.stringify(intent.target.fence) : null;
  for (const [ord, step] of receipt.steps.entries()) {
    const dispatchedMs = ms(step.dispatchedAt);
    const state = attemptState(step);
    const evidenceSha = nativeEvidenceSha(step);
    db.insert(opAttempt)
      .values({
        commandId: receipt.id,
        id: step.id,
        ord,
        kind: step.kind,
        opKey: step.key,
        incarnation,
        openFence: step.kind === "native" ? fence : null,
        state,
        dispatchedMs,
        evidenceSha,
      })
      .onConflictDoUpdate({
        target: [opAttempt.commandId, opAttempt.id],
        set: {
          ord,
          state,
          evidenceSha,
          incarnation: sql`case when ${opAttempt.dispatchedMs} is null then ${incarnation} else ${opAttempt.incarnation} end`,
          dispatchedMs: sql`coalesce(${opAttempt.dispatchedMs}, ${dispatchedMs})`,
        },
      })
      .run();
  }
}

/** One transaction for opaque IDs, receipt revisions, commands and their native attempt rows. */
export function writeJournal(
  db: PeDb,
  commit: {
    readonly mappings: readonly (readonly [string, string])[];
    readonly receipts: readonly { readonly receipt: Receipt; readonly stored: unknown }[];
    readonly incarnation: string;
    readonly now: number;
  },
): Promise<void> {
  return db.write("journal.commit", (tx) => {
    for (const [key, value] of commit.mappings)
      tx.insert(kv).values({ ns: "opaque", key, value }).run();
    for (const { receipt, stored } of commit.receipts) {
      const row = persistedReceiptSchema.parse(stored);
      const json = JSON.stringify(stored);
      const run = runRef(row);
      const { seq } = tx
        .insert(hostFact)
        .values({ kind: "receipt", runRef: run, payloadJson: json, createdMs: commit.now })
        .returning({ seq: hostFact.seq })
        .get();
      if (row.body.kind === "action" && receipt.body.kind === "action")
        writeCommand(
          tx,
          receipt.body.value,
          row.body.value,
          row.id,
          row.revision,
          json,
          run,
          seq,
          commit.incarnation,
          commit.now,
        );
    }
  });
}

/** Drop expired telemetry facts and opaque ids nothing retained names. */
export function pruneJournal(
  db: PeDb,
  expired: { readonly facts: readonly string[]; readonly mappings: readonly string[] },
): Promise<void> {
  return db.write("journal.prune", (tx) => {
    raiseFactFloor(
      tx,
      tx
        .delete(hostFact)
        .where(
          and(
            eq(hostFact.kind, "receipt"),
            ne(bodyKind, "action"),
            inArray(
              receiptId,
              sql`(SELECT value FROM json_each(${JSON.stringify(expired.facts)}))`,
            ),
          ),
        )
        .returning({ seq: hostFact.seq })
        .all(),
    );
    for (const key of expired.mappings)
      tx.delete(kv)
        .where(and(eq(kv.ns, "opaque"), eq(kv.key, key)))
        .run();
  });
}

const decode = (json: string): Receipt | null => {
  try {
    return projectReceipt(persistedReceiptSchema.parse(JSON.parse(json)));
  } catch (error) {
    console.warn("action-journal: a stored receipt no longer decodes and is skipped", error);
    return null;
  }
};

/** Every retained receipt in first-publication order, and every opaque-id mapping. */
export function journalRows({ db }: PeDb): {
  readonly receipts: readonly Receipt[];
  readonly mappings: readonly (readonly [string, string])[];
} {
  const rows = db
    .select({ seq: command.firstSeq, json: command.receiptJson })
    .from(command)
    .unionAll(
      db
        .select({ seq: hostFact.seq, json: hostFact.payloadJson })
        .from(hostFact)
        .where(and(eq(hostFact.kind, "receipt"), ne(bodyKind, "action"))),
    )
    .orderBy(sql`seq`)
    .all();
  const mappings = db
    .select({ key: kv.key, value: kv.value })
    .from(kv)
    .where(eq(kv.ns, "opaque"))
    .all();
  return {
    receipts: rows.flatMap(({ json }) => decode(json) ?? []),
    mappings: mappings.map(({ key, value }) => [key, value] as const),
  };
}
