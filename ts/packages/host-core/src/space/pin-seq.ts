import { historyKv } from "../history/schema.ts";
import type { CoreDb } from "../ports.ts";
import { readKv } from "./observations.ts";

const NS_PIN_SEQ = "space_pin_seq";
const NS_PIN_HEAD = "space_pin_head";
const HEAD = "seq";

export const pinsCommittedThrough = (tx: CoreDb) => Number(readKv(tx, NS_PIN_HEAD, HEAD) ?? 0);

export const commitPinSeq = (tx: CoreDb, pinId: string) => {
  const seq = pinsCommittedThrough(tx) + 1;
  tx.insert(historyKv)
    .values({ ns: NS_PIN_SEQ, key: pinId, value: String(seq) })
    .returning({ key: historyKv.key })
    .all();
  tx.insert(historyKv)
    .values({ ns: NS_PIN_HEAD, key: HEAD, value: String(seq) })
    .onConflictDoUpdate({ target: [historyKv.ns, historyKv.key], set: { value: String(seq) } })
    .returning({ key: historyKv.key })
    .all();
  return seq;
};

export const pinSeqOf = (db: CoreDb, pinId: string) => {
  const value = readKv(db, NS_PIN_SEQ, pinId);
  return value === undefined ? undefined : Number(value);
};
