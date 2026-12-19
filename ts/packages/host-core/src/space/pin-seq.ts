/**
 * Pins in commit order. A pin's sequence is taken inside its own commit transaction, and a History
 * point seals the last one committed (`pinnedThrough`) inside its own: the point holds exactly the
 * pins committed before it, whatever either clock says. Wall-clock `pinnedAtMs` only dates a pin.
 */
import { historyKv } from "../history/schema.ts";
import type { CoreDb } from "../ports.ts";
import { readKv } from "./observations.ts";

/** Pin id → its commit sequence. */
const NS_PIN_SEQ = "space_pin_seq";
const NS_PIN_HEAD = "space_pin_head";
const HEAD = "seq";

/** The last pin sequence committed: every pin at or below it is stored. */
export const pinsCommittedThrough = (tx: CoreDb) => Number(readKv(tx, NS_PIN_HEAD, HEAD) ?? 0);

/** Inside the pin's commit transaction: the next sequence, recorded for `pinId`. */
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

/** A stored pin's commit sequence; undefined for a row that never committed one. */
export const pinSeqOf = (db: CoreDb, pinId: string) => {
  const value = readKv(db, NS_PIN_SEQ, pinId);
  return value === undefined ? undefined : Number(value);
};
