import {
  canonicalRouteInput,
  timeAcceptanceSchema,
  timeContextItemSchema,
  timeDraftSchema,
  timeOutboxRowSchema,
  type TimeAcceptance,
  type TimeContextItem,
  type TimeDestination,
  type TimeDraft,
  type TimeOutboxRow,
  type TimeOutcome,
  type TimeReceipt,
} from "@pe/host-contracts/agent";
import { sha256Hex } from "@pe/host-core/sha256";
import type { CoreDb } from "@pe/host-core";
import { peDbSchema } from "@pe/host-internal/sqlite";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { z } from "zod";

/** Private, local and bounded. Siblings of `private_activity`, never mixed into its key order.
 * Greenfield (ADR 0065): a row that no longer decodes stays unread and is evicted in turn. */
const { kv } = peDbSchema;
export const timeNamespaces = {
  draft: "private_time_draft",
  context: "private_time_context",
  accept: "private_time_accept",
  outbox: "private_time_outbox",
} as const;
const caps = { draft: 64, context: 512, accept: 400 } as const;
const outboxCap = 4096;
type Kind = Exclude<keyof typeof timeNamespaces, "outbox">;

function decode<T>(schema: z.ZodType<T>, value: string): T | undefined {
  try {
    return schema.safeParse(JSON.parse(value)).data;
  } catch {
    return undefined;
  }
}

/** Keys sort chronologically: a day for drafts, a padded sequence for the others. */
function evict(tx: CoreDb, kind: Kind) {
  const ns = timeNamespaces[kind];
  const count = tx
    .select({ n: sql<number>`count(*)` })
    .from(kv)
    .where(eq(kv.ns, ns))
    .get();
  const over = Number(count?.n ?? 0) - caps[kind];
  if (over <= 0) return;
  const oldest = tx
    .select({ key: kv.key })
    .from(kv)
    .where(eq(kv.ns, ns))
    .orderBy(asc(kv.key))
    .limit(over)
    .all();
  for (const { key } of oldest)
    tx.delete(kv)
      .where(and(eq(kv.ns, ns), eq(kv.key, key)))
      .run();
}

function append(tx: CoreDb, kind: "context" | "accept", value: unknown) {
  const ns = timeNamespaces[kind];
  const last = tx
    .select({ key: kv.key })
    .from(kv)
    .where(eq(kv.ns, ns))
    .orderBy(desc(kv.key))
    .limit(1)
    .get();
  const key = String(Number(last?.key ?? 0) + 1).padStart(16, "0");
  tx.insert(kv)
    .values({ ns, key, value: JSON.stringify(value) })
    .run();
  evict(tx, kind);
}

export function readDraft(db: CoreDb, day: string): TimeDraft | undefined {
  const row = db
    .select({ value: kv.value })
    .from(kv)
    .where(and(eq(kv.ns, timeNamespaces.draft), eq(kv.key, day)))
    .get();
  return row && decode(timeDraftSchema, row.value);
}

export function writeDraft(tx: CoreDb, draft: TimeDraft) {
  const value = JSON.stringify(timeDraftSchema.parse(draft));
  tx.insert(kv)
    .values({ ns: timeNamespaces.draft, key: draft.day, value })
    .onConflictDoUpdate({ target: [kv.ns, kv.key], set: { value } })
    .run();
  evict(tx, "draft");
}

const byDay = (kind: Kind, day: string) =>
  and(
    eq(kv.ns, timeNamespaces[kind]),
    sql`case when json_valid(${kv.value}) then json_extract(${kv.value}, '$.day') = ${day} end`,
  );

export function readContext(db: CoreDb, day: string): TimeContextItem[] {
  return db
    .select({ value: kv.value })
    .from(kv)
    .where(byDay("context", day))
    .orderBy(asc(kv.key))
    .all()
    .flatMap(({ value }) => decode(timeContextItemSchema, value) ?? []);
}

export function appendContext(tx: CoreDb, items: readonly TimeContextItem[]) {
  for (const item of items) append(tx, "context", timeContextItemSchema.parse(item));
}

export function latestAcceptance(db: CoreDb, day: string): TimeAcceptance | undefined {
  for (const { value } of db
    .select({ value: kv.value })
    .from(kv)
    .where(byDay("accept", day))
    .orderBy(desc(kv.key))
    .all()) {
    const decoded = decode(timeAcceptanceSchema, value);
    if (decoded) return decoded;
  }
}

export function appendAcceptance(tx: CoreDb, acceptance: TimeAcceptance) {
  append(tx, "accept", timeAcceptanceSchema.parse(acceptance));
}

function acceptanceRow(db: CoreDb, acceptanceId: string) {
  const row = db
    .select({ key: kv.key, value: kv.value })
    .from(kv)
    .where(
      and(
        eq(kv.ns, timeNamespaces.accept),
        sql`case when json_valid(${kv.value}) then json_extract(${kv.value}, '$.acceptanceId') = ${acceptanceId} end`,
      ),
    )
    .get();
  const acceptance = row && decode(timeAcceptanceSchema, row.value);
  return row && acceptance ? { key: row.key, acceptance } : undefined;
}

/** The exact accepted The Current arguments and their digest, by id. */
export function readAcceptance(db: CoreDb, acceptanceId: string): TimeAcceptance | undefined {
  return acceptanceRow(db, acceptanceId)?.acceptance;
}

/** The newest decodable acceptance for its day. A replaced acceptance is never proposed. */
export function currentAcceptance(db: CoreDb, acceptanceId: string) {
  const found = readAcceptance(db, acceptanceId);
  return found && latestAcceptance(db, found.day)?.acceptanceId === acceptanceId
    ? found
    : undefined;
}

export const payloadDigestOf = (payload: TimeAcceptance["payload"]) =>
  sha256Hex(canonicalRouteInput(payload));

const outboxRows = (db: CoreDb, acceptanceId: string) =>
  db
    .select({ key: kv.key, value: kv.value })
    .from(kv)
    .where(
      and(
        eq(kv.ns, timeNamespaces.outbox),
        sql`case when json_valid(${kv.value}) then json_extract(${kv.value}, '$.acceptanceId') = ${acceptanceId} end`,
      ),
    )
    .all();

/** Decodable reservations for one acceptance, in entry order. */
export function readOutbox(db: CoreDb, acceptanceId: string): TimeOutboxRow[] {
  return outboxRows(db, acceptanceId)
    .flatMap(({ value }) => decode(timeOutboxRowSchema, value) ?? [])
    .sort((a, b) => a.index - b.index);
}

export type Confirmation = TimeDestination & {
  acceptanceId: string;
  day: string;
  payloadDigest: string;
  index: number;
};

/** Written and committed before any external call. A second reservation for the same entry
 * refuses whatever state the first is in, so an uncertain send is never repeated, even after a
 * crash. Undecodable rows still count: an unreadable reservation is not permission to resend. */
export function reserveOutbox(
  tx: CoreDb,
  confirmation: Confirmation,
  key: string,
  now: number,
): "reserved" | "not-current" | "changed" | "index" | "reserved-already" {
  const acceptance = currentAcceptance(tx, confirmation.acceptanceId);
  if (!acceptance) return "not-current";
  if (
    acceptance.day !== confirmation.day ||
    acceptance.payloadDigest !== confirmation.payloadDigest ||
    payloadDigestOf(acceptance.payload) !== acceptance.payloadDigest
  )
    return "changed";
  if (!Number.isInteger(confirmation.index) || !acceptance.payload[confirmation.index])
    return "index";
  const taken = outboxRows(tx, confirmation.acceptanceId).some(({ key: existing, value }) => {
    if (existing === key) return true;
    try {
      return JSON.parse(value)?.index === confirmation.index;
    } catch {
      return true;
    }
  });
  if (
    taken ||
    tx
      .select({ key: kv.key })
      .from(kv)
      .where(and(eq(kv.ns, timeNamespaces.outbox), eq(kv.key, key)))
      .get()
  )
    return "reserved-already";
  const { person, label, week, acceptanceId, day, payloadDigest, index } = confirmation;
  const row: TimeOutboxRow = {
    key,
    acceptanceId,
    day,
    payloadDigest,
    index,
    person,
    label,
    week,
    state: "proposing",
    proposalId: null,
    reservedAt: now,
    finishedAt: null,
    receipt: null,
  };
  tx.insert(kv)
    .values({
      ns: timeNamespaces.outbox,
      key,
      value: JSON.stringify(timeOutboxRowSchema.parse(row)),
    })
    .run();
  // Bounded by finished rows only. A proposing or ambiguous row is the guard against resending.
  const finished = tx
    .select({ key: kv.key, value: kv.value })
    .from(kv)
    .where(eq(kv.ns, timeNamespaces.outbox))
    .all()
    .flatMap(({ key: rowKey, value }) => {
      const decoded = decode(timeOutboxRowSchema, value);
      return decoded?.state === "proposed" || decoded?.state === "refused"
        ? [{ rowKey, reservedAt: decoded.reservedAt }]
        : [];
    });
  const over = finished.length - outboxCap;
  for (const { rowKey } of finished.sort((a, b) => a.reservedAt - b.reservedAt).slice(0, over))
    tx.delete(kv)
      .where(and(eq(kv.ns, timeNamespaces.outbox), eq(kv.key, rowKey)))
      .run();
  return "reserved";
}

/** Finishes a proposing reservation exactly once. */
export function finishOutbox(
  tx: CoreDb,
  key: string,
  outcome: TimeOutcome,
  now: number,
): "finished" | "missing" | "finished-already" {
  const row = tx
    .select({ value: kv.value })
    .from(kv)
    .where(and(eq(kv.ns, timeNamespaces.outbox), eq(kv.key, key)))
    .get();
  const current = row && decode(timeOutboxRowSchema, row.value);
  if (!current) return "missing";
  if (current.state !== "proposing") return "finished-already";
  const next: TimeOutboxRow = {
    ...current,
    state: outcome.state,
    proposalId: outcome.state === "proposed" ? outcome.proposalId : null,
    finishedAt: now,
  };
  tx.update(kv)
    .set({ value: JSON.stringify(timeOutboxRowSchema.parse(next)) })
    .where(and(eq(kv.ns, timeNamespaces.outbox), eq(kv.key, key)))
    .run();
  return "finished";
}

/** Records what a read-only lookup by the same key found. It never changes the send outcome and
 * never makes a row sendable again. A receipt's proposal must match one already recorded. */
export function recordReceipt(
  tx: CoreDb,
  key: string,
  receipt: TimeReceipt,
): "recorded" | "missing" | "mismatch" {
  const row = tx
    .select({ value: kv.value })
    .from(kv)
    .where(and(eq(kv.ns, timeNamespaces.outbox), eq(kv.key, key)))
    .get();
  const current = row && decode(timeOutboxRowSchema, row.value);
  if (!current) return "missing";
  if (receipt.found && current.proposalId !== null && current.proposalId !== receipt.proposalId)
    return "mismatch";
  tx.update(kv)
    .set({ value: JSON.stringify(timeOutboxRowSchema.parse({ ...current, receipt })) })
    .where(and(eq(kv.ns, timeNamespaces.outbox), eq(kv.key, key)))
    .run();
  return "recorded";
}
