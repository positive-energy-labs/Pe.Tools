import type { FeedDep } from "@pe/host-contracts/agent";
import { max } from "drizzle-orm";
import { Context, Effect, Layer } from "effect";
import { hostFact } from "../../../host-internal/src/sqlite/schema-facts.ts";
import { AuthorityDb } from "../ports.ts";

const DEFAULT_MAX_CLOCK_DEPS = 4096;

export interface FactClockService {
  readonly last: Effect.Effect<number>;
  readonly externalSeq: Effect.Effect<number>;
  readonly moved: (sinceSeq: number, deps: ReadonlyArray<FeedDep>) => Effect.Effect<boolean>;
  readonly commit: (dep: FeedDep, seq?: number) => Effect.Effect<number>;
  readonly commitSync: (dep: FeedDep, seq?: number) => number;
}

export class FactClock extends Context.Service<FactClock, FactClockService>()("pe/FactClock") {
  static readonly layer = (maxDeps = DEFAULT_MAX_CLOCK_DEPS): Layer.Layer<FactClock> =>
    Layer.sync(FactClock, () => makeFactClock(maxDeps));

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
