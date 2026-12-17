/**
 * The one way a host-core owner says a commit moved what a read depends on: a `reading` row in
 * `pe.db` `host_fact` per dep (the `/feed` tail publishes it; `ReadDoor.seq` shares its sequence),
 * then `FactClock` when the host has one, so an in-flight read of that dep retries.
 */
import type { FeedDep } from "@pe/host-contracts/agent";
import { Clock, Effect, Option } from "effect";
import { hostFact } from "../../../host-internal/src/sqlite/schema-facts.ts";
import { AuthorityDb, type CoreDb } from "../ports.ts";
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
 * After an owner's commit: publish the deps it moved. Built once with the owner. A failed publish
 * never fails the committed write; a reader's next re-read still sees it.
 */
export const makePublishMoved = Effect.gen(function* () {
  const db = yield* AuthorityDb;
  const clock = Option.getOrUndefined(yield* Effect.serviceOption(FactClock));
  return (deps: readonly FeedDep[]) =>
    Effect.gen(function* () {
      if (!deps.length) return;
      const nowMs = yield* Clock.currentTimeMillis;
      const facts = yield* db
        .tx("reading-facts.moved", (tx) => insertReadingFacts(tx, deps, nowMs))
        .pipe(Effect.orElseSucceed(() => deps.map((dep) => ({ dep, seq: undefined }))));
      for (const fact of facts) clock?.commitSync(fact.dep, fact.seq);
    });
});
