/**
 * The kept answers of one document, owned by its timeline rather than by any point.
 *
 * One `kv` row per answer under `history_answer`, keyed `<document>\0<read>\0<args>\0<seq>`: the
 * answer sealed at point `seq` stands from that point until the next row of the same question. A
 * point is a seq; its view is the newest row at or before it for each question. So a point stores
 * nothing for answers it did not seal (a point with no new asks adds no answer row), pruning a
 * point never takes an answer a later point shows, and a question asked again ends its old
 * answer's standing at the next point whether or not the new answer survives to be sealed:
 * asking writes a `withdrawn` row there, which the seal replaces with the new answer.
 *
 * Portable: no Node module.
 */
import { and, asc, desc, eq, gte, lt } from "drizzle-orm";
import { z } from "zod";
import type { CoreDb } from "../ports.ts";
import { historyKv } from "./schema.ts";

export const NS_ANSWER = "history_answer";

const SEQ_WIDTH = 12;
export const padSeq = (seq: number): string =>
  String(Math.max(0, Math.trunc(seq))).padStart(SEQ_WIDTH, "0");

const textEncoder = new TextEncoder();
const rowBytes = (value: string) => textEncoder.encode(value).byteLength;

const docRange = (document: string) =>
  and(
    eq(historyKv.ns, NS_ANSWER),
    gte(historyKv.key, `${document}\0`),
    lt(historyKv.key, `${document}\x01`),
  );
const slotOf = (document: string, read: string, argsKey: string) =>
  `${document}\0${read}\0${argsKey}\0`;
export const answerKey = (document: string, read: string, argsKey: string, seq: number) =>
  `${slotOf(document, read, argsKey)}${padSeq(seq)}`;

const withdrawnSchema = z.strictObject({ withdrawn: z.literal(true) });
const WITHDRAWN = JSON.stringify({ withdrawn: true });

/** One stored row: its question (from the key, so an unreadable value still has one) and seq. */
export interface AnswerRow {
  readonly key: string;
  readonly slot: string;
  readonly seq: number;
  readonly value: string;
  readonly withdrawn: boolean;
}

const rowOf = (document: string, key: string, value: string): AnswerRow => {
  let withdrawn = false;
  try {
    withdrawn = withdrawnSchema.safeParse(JSON.parse(value)).success;
  } catch {
    // An unreadable value is an answer row its reader reports as a gap.
  }
  return {
    key,
    slot: key.slice(document.length + 1, -SEQ_WIDTH - 1),
    seq: Number.parseInt(key.slice(-SEQ_WIDTH), 10),
    value,
    withdrawn,
  };
};

/** Every row of `document`, oldest first within each question. */
export const documentRows = (db: CoreDb, document: string): AnswerRow[] =>
  db
    .select({ key: historyKv.key, value: historyKv.value })
    .from(historyKv)
    .where(docRange(document))
    .orderBy(asc(historyKv.key))
    .all()
    .map((row) => rowOf(document, row.key, row.value));

/** The row standing at point `seq` for each question; a withdrawn one stands as no answer. */
export const standingAt = (rows: ReadonlyArray<AnswerRow>, seq: number): AnswerRow[] => {
  const newest = new Map<string, AnswerRow>();
  for (const row of rows) if (row.seq <= seq) newest.set(row.slot, row);
  return [...newest.values()].filter((row) => !row.withdrawn);
};

/**
 * A question asked again after point `nextSeq - 1`: its sealed answer stops standing at `nextSeq`.
 * Writes the `withdrawn` row only when a sealed answer is standing; returns the bytes it added.
 */
export const withdraw = (
  tx: CoreDb,
  document: string,
  read: string,
  argsKey: string,
  nextSeq: number,
): number => {
  const slot = slotOf(document, read, argsKey);
  const latest = tx
    .select({ key: historyKv.key, value: historyKv.value })
    .from(historyKv)
    .where(
      and(eq(historyKv.ns, NS_ANSWER), gte(historyKv.key, slot), lt(historyKv.key, `${slot}~`)),
    )
    .orderBy(desc(historyKv.key))
    .limit(1)
    .get();
  const standing = latest && rowOf(document, latest.key, latest.value);
  if (!standing || standing.withdrawn || standing.seq >= nextSeq) return 0;
  tx.insert(historyKv)
    .values({ ns: NS_ANSWER, key: answerKey(document, read, argsKey, nextSeq), value: WITHDRAWN })
    .returning({ key: historyKv.key })
    .all();
  return rowBytes(WITHDRAWN);
};

/** The bytes a row at `key` already holds (a `withdrawn` row a seal replaces), or 0. */
export const replacedBytes = (tx: CoreDb, key: string): number => {
  const row = tx
    .select({ value: historyKv.value })
    .from(historyKv)
    .where(and(eq(historyKv.ns, NS_ANSWER), eq(historyKv.key, key)))
    .get();
  return row ? rowBytes(row.value) : 0;
};

/**
 * The rows no retained point can show once `oldest` is the document's oldest point, as point `seq`
 * seals answers to `sealing`: each question's rows at or before `oldest` except the one standing
 * there, and that one too when it is withdrawn (nothing older remains for it to mask) or when this
 * seal, itself the oldest point, answers the question anew. A `withdrawn` row at `seq` that this
 * seal replaces is the seal's to account, not pruning's.
 */
export const prunable = (
  rows: ReadonlyArray<AnswerRow>,
  oldest: number,
  seq: number,
  sealing: ReadonlySet<string>,
): AnswerRow[] => {
  const bySlot = new Map<string, AnswerRow[]>();
  for (const row of rows)
    if (row.seq <= oldest && !(row.seq === seq && sealing.has(row.slot)))
      bySlot.set(row.slot, [...(bySlot.get(row.slot) ?? []), row]);
  return [...bySlot].flatMap(([slot, older]) =>
    older.at(-1)!.withdrawn || (oldest === seq && sealing.has(slot)) ? older : older.slice(0, -1),
  );
};

export const slotKey = (read: string, argsKey: string) => `${read}\0${argsKey}`;
export const sizeOf = rowBytes;
