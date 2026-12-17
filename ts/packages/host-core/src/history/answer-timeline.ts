/**
 * The kept answers of one document, owned by its timeline rather than by any point.
 *
 * One `kv` row per answer under `history_answer`, keyed `<document>\0<read>\0<args>\0<seq>`: the
 * answer sealed at point `seq` stands from that point until the next row of the same question. A
 * point is a seq; its view is the newest row at or before it for each question. So a point stores
 * nothing for answers it did not seal (a point with no new asks adds no answer row), pruning a
 * point never takes an answer a later point shows, and a question asked again ends its old
 * answer's standing at the next point whether or not the new answer survives to be sealed: that
 * seal writes the new answer, or a `withdrawn` row when it was let go, in its own transaction.
 *
 * Portable: no Node module.
 */
import { and, asc, eq, gte, lt } from "drizzle-orm";
import { z } from "zod";
import type { CoreDb } from "../ports.ts";
import { historyKv } from "./schema.ts";

export const NS_ANSWER = "history_answer";

const SEQ_WIDTH = 12;
export const padSeq = (seq: number): string =>
  String(Math.max(0, Math.trunc(seq))).padStart(SEQ_WIDTH, "0");

const textEncoder = new TextEncoder();
const rowBytes = (value: string) => textEncoder.encode(value).byteLength;

/** A document's rows, or only those of one read. */
const docRange = (document: string, read?: string) => {
  const head = read === undefined ? document : `${document}\0${read}`;
  return and(
    eq(historyKv.ns, NS_ANSWER),
    gte(historyKv.key, `${head}\0`),
    lt(historyKv.key, `${head}\x01`),
  );
};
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

/** Every row of `document` (or of its one `read`), oldest first within each question. */
export const documentRows = (db: CoreDb, document: string, read?: string): AnswerRow[] =>
  db
    .select({ key: historyKv.key, value: historyKv.value })
    .from(historyKv)
    .where(docRange(document, read))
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
 * The `withdrawn` rows point `seq` writes for questions asked since the last point but not answered
 * by it (`asked`, or every question when too many were asked to track): each ends the answer
 * standing before it. A question with no standing answer needs none.
 */
export const withdrawals = (
  rows: ReadonlyArray<AnswerRow>,
  asked: ReadonlySet<string> | "every",
  seq: number,
  sealing: ReadonlySet<string>,
): Array<{ readonly slot: string; readonly key: string; readonly value: string }> =>
  standingAt(rows, seq - 1)
    .filter((row) => (asked === "every" || asked.has(row.slot)) && !sealing.has(row.slot))
    .map((row) => ({
      slot: row.slot,
      key: `${row.key.slice(0, -SEQ_WIDTH)}${padSeq(seq)}`,
      value: WITHDRAWN,
    }));

/**
 * The rows no retained point can show once `oldest` is the document's oldest point, as point `seq`
 * writes a row for each question in `rewritten`: each question's rows at or before `oldest` except
 * the one standing there, and that one too when it is withdrawn (nothing older remains for it to
 * mask) or when this point, itself the oldest, rewrites the question.
 */
export const prunable = (
  rows: ReadonlyArray<AnswerRow>,
  oldest: number,
  seq: number,
  rewritten: ReadonlySet<string>,
): AnswerRow[] => {
  const bySlot = new Map<string, AnswerRow[]>();
  for (const row of rows)
    if (row.seq <= oldest) bySlot.set(row.slot, [...(bySlot.get(row.slot) ?? []), row]);
  return [...bySlot].flatMap(([slot, older]) =>
    older.at(-1)!.withdrawn || (oldest === seq && rewritten.has(slot)) ? older : older.slice(0, -1),
  );
};

export const slotKey = (read: string, argsKey: string) => `${read}\0${argsKey}`;
/** A document's pending row for one question slot (`slotKey`), before any point seals it. */
export const pendingKey = (document: string, slot: string) => `${document}\0${slot}`;
/** Every key `pendingKey(document, …)` spells, for one document. */
export const pendingRange = (document: string) =>
  and(gte(historyKv.key, `${document}\0`), lt(historyKv.key, `${document}\x01`));
export const sizeOf = rowBytes;
