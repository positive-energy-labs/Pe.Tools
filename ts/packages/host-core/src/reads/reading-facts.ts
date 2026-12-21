import type { FeedDep } from "@pe/host-contracts/agent";
import { Effect } from "effect";
import { hostFact } from "../../../host-internal/src/sqlite/schema-facts.ts";
import type { CoreDb } from "../ports.ts";
import { FactClock } from "./fact-clock.ts";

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

export const makeMovedFacts = Effect.gen(function* () {
  const clock = yield* FactClock;
  return (tx: CoreDb, deps: readonly FeedDep[], createdMs: number): void => {
    for (const fact of insertReadingFacts(tx, deps, createdMs))
      clock.commitSync(fact.dep, fact.seq);
  };
});
