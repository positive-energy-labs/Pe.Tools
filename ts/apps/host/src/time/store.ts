import {
  timeAcceptanceSchema,
  timeContextItemSchema,
  timeDraftSchema,
  type TimeAcceptance,
  type TimeContextItem,
  type TimeDraft,
} from "@pe/host-contracts/agent";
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
} as const;
const caps = { draft: 64, context: 512, accept: 400 } as const;
type Kind = keyof typeof timeNamespaces;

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

/** Delivery seam: the exact accepted The Current arguments and their digest. */
export function readAcceptance(db: CoreDb, acceptanceId: string): TimeAcceptance | undefined {
  return acceptanceRow(db, acceptanceId)?.acceptance;
}

/** Delivery records which accepted bytes left. A digest that is not the stored one refuses. */
export function recordDelivery(
  tx: CoreDb,
  acceptanceId: string,
  payloadDigest: string,
  delivery: NonNullable<TimeAcceptance["delivery"]>,
): "recorded" | "missing" | "digest-mismatch" {
  const found = acceptanceRow(tx, acceptanceId);
  if (!found) return "missing";
  if (found.acceptance.payloadDigest !== payloadDigest) return "digest-mismatch";
  tx.update(kv)
    .set({ value: JSON.stringify({ ...found.acceptance, delivery }) })
    .where(and(eq(kv.ns, timeNamespaces.accept), eq(kv.key, found.key)))
    .run();
  return "recorded";
}
