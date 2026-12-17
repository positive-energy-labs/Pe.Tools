/**
 * The one way a host-core owner says a commit moved what a read depends on: a `reading` row in
 * `pe.db` `host_fact` per dep (the `/feed` tail publishes it; `ReadDoor.seq` shares its sequence)
 * and the host's one `FactClock`, so an in-flight read of that dep retries and a later caller never
 * joins a flight that started before the change.
 */
import type { FeedDep } from "@pe/host-contracts/agent";
import { Effect } from "effect";
import { hostFact } from "../../../host-internal/src/sqlite/schema-facts.ts";
import type { CoreDb } from "../ports.ts";
import { FactClock } from "./fact-clock.ts";

/** Inside a caller's own transaction: one `reading` fact per dep, with its sequence. */
export function insertReadingFacts(tx: CoreDb, deps: readonly FeedDep[], createdMs: number) {
  return deps.map((dep) => ({
    dep,
    seq: tx
      .insert(hostFact)
      .values({
        kind: "reading",
        payloadJson: JSON.stringify({ kind: "reading", key: dep, dep }),
        createdMs,
      })
      .returning({ seq: hostFact.seq })
      .get()!.seq,
  }));
}

/**
 * Built once with an owner: `moved(tx, deps, ms)` inside the owner's own domain transaction writes
 * the facts and moves the clock in that same synchronous step (P-074).
 *
 * Exception to P-049 (the journal moves the clock only after its commit, so a rollback never moves
 * it): between that commit and the clock a reader could take the new durable sequence with the old
 * clock and join a flight that read before the change. Here the SQLite commit follows in the same
 * synchronous step, so no reader runs in between; a rollback only costs readers one spurious retry.
 */
export const makeMovedFacts = Effect.gen(function* () {
  const clock = yield* FactClock;
  return (tx: CoreDb, deps: readonly FeedDep[], createdMs: number): void => {
    for (const fact of insertReadingFacts(tx, deps, createdMs))
      clock.commitSync(fact.dep, fact.seq);
  };
});
