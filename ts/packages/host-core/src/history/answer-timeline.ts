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
  } catch {}
  return {
    key,
    slot: key.slice(document.length + 1, -SEQ_WIDTH - 1),
    seq: Number.parseInt(key.slice(-SEQ_WIDTH), 10),
    value,
    withdrawn,
  };
};

export const documentRows = (db: CoreDb, document: string, read?: string): AnswerRow[] =>
  db
    .select({ key: historyKv.key, value: historyKv.value })
    .from(historyKv)
    .where(docRange(document, read))
    .orderBy(asc(historyKv.key))
    .all()
    .map((row) => rowOf(document, row.key, row.value));

export const standingAt = (rows: ReadonlyArray<AnswerRow>, seq: number): AnswerRow[] => {
  const newest = new Map<string, AnswerRow>();
  for (const row of rows) if (row.seq <= seq) newest.set(row.slot, row);
  return [...newest.values()].filter((row) => !row.withdrawn);
};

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
export const pendingKey = (document: string, slot: string) => `${document}\0${slot}`;
export const pendingRange = (document: string) =>
  and(gte(historyKv.key, `${document}\0`), lt(historyKv.key, `${document}\x01`));
export const sizeOf = rowBytes;
