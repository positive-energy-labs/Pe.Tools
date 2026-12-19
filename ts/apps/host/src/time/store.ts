import {
  canonicalRouteInput,
  timeAcceptanceSchema,
  timeContextItemSchema,
  timeDraftSchema,
  timeDeliverySchema,
  type timeProposeResultSchema,
  type TimeAcceptance,
  type TimeContextItem,
  type TimeDestination,
  type TimeDelivery,
  type TimeDraft,
} from "@pe/host-contracts/agent";
import { sha256Hex } from "@pe/host-core/sha256";
import type { CoreDb } from "@pe/host-core";
import { peDbSchema } from "@pe/host-internal/sqlite";
import { and, asc, desc, eq, ne, sql } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import type { z } from "zod";

/** Private, local and bounded. Siblings of `private_activity`, never mixed into its key order.
 * Greenfield (ADR 0065): a row that no longer decodes stays unread and is evicted in turn. */
const { kv } = peDbSchema;
export const timeNamespaces = {
  draft: "private_time_draft",
  context: "private_time_context",
  accept: "private_time_accept",
  delivery: "private_time_delivery",
} as const;
const caps = { draft: 64, context: 512, accept: 400 } as const;
const refusedCap = 4096;
type Kind = Exclude<keyof typeof timeNamespaces, "delivery">;

function decode<T>(schema: z.ZodType<T>, value: string): T | undefined {
  try {
    return schema.safeParse(JSON.parse(value)).data;
  } catch {
    return undefined;
  }
}

/** Keys sort chronologically: a day for drafts, a padded sequence for the others. The row just
 * written (`keep`) is never the one evicted, so a request for an old day keeps its own draft. */
function evict(tx: CoreDb, kind: Kind, keep?: string) {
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
    .where(keep === undefined ? eq(kv.ns, ns) : and(eq(kv.ns, ns), ne(kv.key, keep)))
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
  evict(tx, "draft", draft.day);
}

const byDay = (kind: keyof typeof timeNamespaces, day: string) =>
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

type TimeOutcome = z.output<typeof timeProposeResultSchema>["outcome"];

/** An acceptance's digest covers the ordered keys and The Current's arguments, nothing else:
 * measured evidence and editable citations stay outside it. One owner for save and propose. */
export const payloadDigestOf = (entries: readonly { key: string; args: unknown }[]) =>
  sha256Hex(canonicalRouteInput(entries.map(({ key, args }) => ({ key, args }))));

/** Rows that block another send of one entry. Matched on the raw JSON so a row that no longer
 * decodes still blocks: an unreadable send is not permission to send again. Only an explicit
 * refusal opens a next attempt. */
const sendsOf = (day: string, entry: string) =>
  and(
    eq(kv.ns, timeNamespaces.delivery),
    sql`case when json_valid(${kv.value}) then json_extract(${kv.value}, '$.day') = ${day} and json_extract(${kv.value}, '$.entry') = ${entry} end`,
  );

/** Every decodable send for one day, oldest first. */
export function readDeliveries(db: CoreDb, day: string): TimeDelivery[] {
  return db
    .select({ value: kv.value })
    .from(kv)
    .where(byDay("delivery", day))
    .all()
    .flatMap(({ value }) => decode(timeDeliverySchema, value) ?? [])
    .sort((a, b) => a.reservedAt - b.reservedAt || a.attempt - b.attempt);
}

/** Entry keys of one day that may not be sent or changed: a send is under way, uncertain or
 * received. */
export function heldEntries(db: CoreDb, day: string): Set<string> {
  return new Set(
    db
      .select({ value: kv.value })
      .from(kv)
      .where(byDay("delivery", day))
      .all()
      .flatMap(({ value }) => {
        try {
          const row = JSON.parse(value) as { entry?: unknown; state?: unknown };
          return row.state === "refused" || typeof row.entry !== "string" ? [] : [row.entry];
        } catch {
          return [];
        }
      }),
  );
}

/** What sends that still stand claim on `days`: each one's application and spans. `unknowable`
 * when a send that is not a refusal no longer decodes, since what it claimed cannot be read. */
export function heldClaims(db: CoreDb, days: readonly string[]) {
  const claims: { app: string; spans: readonly (readonly [number, number])[] }[] = [];
  let unknowable = false;
  for (const day of days)
    for (const { value } of db
      .select({ value: kv.value })
      .from(kv)
      .where(byDay("delivery", day))
      .all()) {
      let state: unknown;
      try {
        state = (JSON.parse(value) as { state?: unknown }).state;
      } catch {
        unknowable = true;
        continue;
      }
      if (state === "refused") continue;
      const row = decode(timeDeliverySchema, value);
      if (!row) unknowable = true;
      else if (row.measured) claims.push({ app: row.measured.app, spans: row.measured.spans });
    }
  return { claims, unknowable };
}

/** The next attempt number for one entry, or "held" while a send blocks it. */
export function nextAttempt(db: CoreDb, day: string, entry: string): number | "held" {
  let attempt = 0;
  for (const { value } of db
    .select({ value: kv.value })
    .from(kv)
    .where(sendsOf(day, entry))
    .all()) {
    try {
      const row = JSON.parse(value) as { attempt?: unknown; state?: unknown };
      if (row.state !== "refused" || typeof row.attempt !== "number") return "held";
      attempt = Math.max(attempt, row.attempt);
    } catch {
      return "held";
    }
  }
  return attempt + 1;
}

export type Reservation = TimeDestination & {
  acceptanceId: string;
  day: string;
  zone: string;
  payloadDigest: string;
  entry: string;
  attempt: number;
};

/** Written and committed before any external call, only for the current exact acceptance of the
 * current stored draft in the same zone, and only when nothing blocks the entry. A send that is
 * under way, uncertain or received is never repeated, even after a crash, an edit, a new
 * acceptance or a rebuild. */
export function reserveDelivery(
  tx: CoreDb,
  reservation: Reservation,
  args: TimeDelivery["args"],
  key: string,
  now: number,
): "reserved" | "not-current" | "changed" | "window-changed" | "entry" | "held" {
  const acceptance = currentAcceptance(tx, reservation.acceptanceId);
  if (!acceptance) return "not-current";
  const draft = readDraft(tx, acceptance.day);
  if (
    acceptance.day !== reservation.day ||
    acceptance.payloadDigest !== reservation.payloadDigest ||
    payloadDigestOf(acceptance.entries) !== acceptance.payloadDigest ||
    draft?.digest !== acceptance.draftDigest
  )
    return "changed";
  if (draft.zone !== reservation.zone || acceptance.zone !== reservation.zone)
    return "window-changed";
  const accepted = acceptance.entries.find((item) => item.key === reservation.entry);
  if (!accepted || !isDeepStrictEqual(accepted.args, args)) return "entry";
  const attempt = nextAttempt(tx, reservation.day, reservation.entry);
  if (
    attempt !== reservation.attempt ||
    tx
      .select({ key: kv.key })
      .from(kv)
      .where(and(eq(kv.ns, timeNamespaces.delivery), eq(kv.key, key)))
      .get()
  )
    return "held";
  const { person, label, week, acceptanceId, day, entry } = reservation;
  const row: TimeDelivery = {
    key,
    day,
    entry,
    attempt,
    args,
    measured: accepted.measured,
    acceptanceId,
    person,
    label,
    week,
    state: "proposing",
    proposalId: null,
    reservedAt: now,
    finishedAt: null,
  };
  tx.insert(kv)
    .values({
      ns: timeNamespaces.delivery,
      key,
      value: JSON.stringify(timeDeliverySchema.parse(row)),
    })
    .run();
  trimRefusals(tx);
  return "reserved";
}

/** Sends are bounded by refusals only, oldest first and only past the cap. Every other row is the
 * guard against a second send of its entry, and each one took the person's own click. */
export function trimRefusals(tx: CoreDb) {
  const refusedRows = tx
    .select({ key: kv.key, value: kv.value })
    .from(kv)
    .where(eq(kv.ns, timeNamespaces.delivery))
    .all()
    .flatMap(({ key: rowKey, value }) => {
      const decoded = decode(timeDeliverySchema, value);
      return decoded?.state === "refused" ? [{ rowKey, reservedAt: decoded.reservedAt }] : [];
    });
  const over = refusedRows.length - refusedCap;
  if (over <= 0) return;
  for (const { rowKey } of refusedRows.sort((a, b) => a.reservedAt - b.reservedAt).slice(0, over))
    tx.delete(kv)
      .where(and(eq(kv.ns, timeNamespaces.delivery), eq(kv.key, rowKey)))
      .run();
}

export function readDelivery(db: CoreDb, key: string) {
  const row = db
    .select({ value: kv.value })
    .from(kv)
    .where(and(eq(kv.ns, timeNamespaces.delivery), eq(kv.key, key)))
    .get();
  return row && decode(timeDeliverySchema, row.value);
}
function writeDelivery(tx: CoreDb, row: TimeDelivery) {
  tx.update(kv)
    .set({ value: JSON.stringify(timeDeliverySchema.parse(row)) })
    .where(and(eq(kv.ns, timeNamespaces.delivery), eq(kv.key, row.key)))
    .run();
}

/** Finishes a proposing send exactly once. */
export function finishDelivery(
  tx: CoreDb,
  key: string,
  outcome: TimeOutcome,
  now: number,
): "finished" | "missing" | "finished-already" {
  const current = readDelivery(tx, key);
  if (!current) return "missing";
  if (current.state !== "proposing") return "finished-already";
  writeDelivery(tx, {
    ...current,
    state: outcome.state,
    proposalId: outcome.state === "proposed" ? outcome.proposalId : null,
    finishedAt: now,
  });
  return "finished";
}

/** A scoped receipt found under the row's own key settles an uncertain send as proposed: The
 * Current holds it, and its decision lives there. Only a proposing or ambiguous row moves, once.
 * A miss writes nothing, so a later miss can never undo a receipt. */
export function reconcileDelivery(
  tx: CoreDb,
  key: string,
  proposalId: string,
  now: number,
): "reconciled" | "missing" | "settled" {
  const current = readDelivery(tx, key);
  if (!current) return "missing";
  if (current.state !== "proposing" && current.state !== "ambiguous") return "settled";
  writeDelivery(tx, { ...current, state: "proposed", proposalId, finishedAt: now });
  return "reconciled";
}
