/**
 * Per-instance monotonic fact clock for read fencing (ADR 0072, Seam 3).
 * Tracks the last committed `seq` globally and per `FeedDep` inside a bounded LRU map;
 * zero module-level state so concurrent Host A / Host B instances stay completely isolated.
 */
import type { FeedDep } from "@pe/host-contracts/agent";
import { max } from "drizzle-orm";
import { Context, Effect, Layer } from "effect";
import { hostFact } from "../../../host-internal/src/sqlite/schema-facts.ts";
import { AuthorityDb } from "../ports.ts";

const DEFAULT_MAX_CLOCK_DEPS = 4096;

export interface FactClockService {
  /** The last committed internal clock sequence number (0 before any fact has landed). */
  readonly last: Effect.Effect<number>;
  /**
   * The canonical persisted `host_fact.seq` cursor returned on `StatelessRead.seq` (P-064).
   * Always aligned with the `/feed` SQLite sequence space when backed by `AuthorityDb` so every
   * subsequent `/feed` fact has `fact.seq > held.seq`; defaults to `last` in pure in-memory tests.
   */
  readonly externalSeq: Effect.Effect<number>;
  /** True if any dep in `deps` moved after `sinceSeq` (or `sinceSeq` is below the evicted floor). */
  readonly moved: (sinceSeq: number, deps: ReadonlyArray<FeedDep>) => Effect.Effect<boolean>;
  /** Commit a fact touching `dep` at an optional explicit `seq` (default: monotonic `++seq`). */
  readonly commit: (dep: FeedDep, seq?: number) => Effect.Effect<number>;
  /** Synchronously commit a fact touching `dep` in the same step as a `host_fact` insert (P-074). */
  readonly commitSync: (dep: FeedDep, seq?: number) => number;
}

export class FactClock extends Context.Service<FactClock, FactClockService>()("pe/FactClock") {
  static readonly layer = (maxDeps = DEFAULT_MAX_CLOCK_DEPS): Layer.Layer<FactClock> =>
    Layer.sync(FactClock, () => makeFactClock(maxDeps));

  /**
   * Builds a `FactClock` whose `externalSeq` reads `coalesce(max(host_fact.seq), 0)` directly
   * from `AuthorityDb` so `ReadDoor` answers share one monotonic cursor space with `/feed` (P-064).
   */
  static readonly layerWithDb = (
    maxDeps = DEFAULT_MAX_CLOCK_DEPS,
  ): Layer.Layer<FactClock, never, AuthorityDb> =>
    Layer.effect(
      FactClock,
      Effect.gen(function* () {
        const db = yield* AuthorityDb;
        const readExternalSeq = db
          .read(
            (tx) =>
              tx
                .select({ last: max(hostFact.seq) })
                .from(hostFact)
                .limit(1)
                .get()?.last ?? 0,
          )
          .pipe(Effect.orElseSucceed(() => 0));
        return makeFactClock(maxDeps, readExternalSeq);
      }),
    );
}

export function makeFactClock(
  maxDeps = DEFAULT_MAX_CLOCK_DEPS,
  readExternalSeq?: Effect.Effect<number>,
): FactClockService {
  let currentSeq = 0;
  let evictedFloor = 0;
  const movedAt = new Map<FeedDep, number>();

  const recordDep = (dep: FeedDep, seq: number): void => {
    movedAt.delete(dep);
    movedAt.set(dep, seq);
    while (movedAt.size > maxDeps) {
      const oldest = movedAt.entries().next().value as [FeedDep, number] | undefined;
      if (!oldest) break;
      movedAt.delete(oldest[0]);
      if (oldest[1] > evictedFloor) evictedFloor = oldest[1];
    }
  };

  const commitSync = (dep: FeedDep, seq?: number): number => {
    const next = seq !== undefined ? Math.max(currentSeq + 1, seq) : currentSeq + 1;
    currentSeq = next;
    recordDep(dep, next);
    return next;
  };

  return FactClock.of({
    last: Effect.sync(() => currentSeq),
    externalSeq: readExternalSeq ?? Effect.sync(() => currentSeq),
    moved: (sinceSeq, deps) =>
      Effect.sync(() => {
        if (sinceSeq < evictedFloor) return true;
        for (const dep of deps) {
          if ((movedAt.get(dep) ?? 0) > sinceSeq) return true;
        }
        return false;
      }),
    commit: (dep, seq) => Effect.sync(() => commitSync(dep, seq)),
    commitSync,
  });
}
