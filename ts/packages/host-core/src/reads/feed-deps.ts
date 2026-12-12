/**
 * Fiber-scoped `FeedDeps` collector provided by `ReadDoor` around each evaluation.
 * Leaf services call `FeedDeps.record(dep)`; product reads never record deps manually.
 */
import type { FeedDep } from "@pe/host-contracts/agent";
import { Effect, Layer, Ref } from "effect";
import { FeedDeps, type Flight } from "../services.ts";

/** Create one fresh fiber-scoped `FeedDeps` collector backed by an Effect `Ref`. */
export const makeFeedDepsCollector = Effect.fn("FeedDeps.makeCollector")(function* () {
  const ref = yield* Ref.make<ReadonlySet<FeedDep>>(new Set());

  const service: FeedDeps["Service"] = FeedDeps.of({
    record: (dep) =>
      Ref.update(ref, (current) => {
        if (current.has(dep)) return current;
        const next = new Set(current);
        next.add(dep);
        return next;
      }),
  });

  const snapshot: Effect.Effect<ReadonlyArray<FeedDep>> = Ref.get(ref).pipe(
    Effect.map((deps) => [...deps].sort()),
  );

  return { service, snapshot } as const;
});

/** Run an effect with a fresh fiber-scoped `FeedDeps` and return `{ value, deps }`. */
export const collectFeedDeps = <A, E, R>(
  effect: Effect.Effect<A, E, R | FeedDeps>,
): Effect.Effect<Flight<A>, E, Exclude<R, FeedDeps>> =>
  Effect.gen(function* () {
    const collector = yield* makeFeedDepsCollector();
    const value = yield* effect.pipe(Effect.provideService(FeedDeps, collector.service));
    const deps = yield* collector.snapshot;
    return { value, deps };
  });

/** Record a single dep into the current evaluation's `FeedDeps`. */
export const recordFeedDep = (dep: FeedDep): Effect.Effect<void, never, FeedDeps> =>
  Effect.gen(function* () {
    const deps = yield* FeedDeps;
    yield* deps.record(dep);
  });

/** Record multiple deps into the current evaluation's `FeedDeps`. */
export const recordFeedDeps = (
  deps: ReadonlyArray<FeedDep>,
): Effect.Effect<void, never, FeedDeps> =>
  Effect.gen(function* () {
    const sink = yield* FeedDeps;
    for (const dep of deps) yield* sink.record(dep);
  });

/** No-op `FeedDeps` Layer for callers outside `ReadDoor` (never used inside `ReadDoor`). */
export const FeedDepsNoopLayer: Layer.Layer<FeedDeps> = Layer.succeed(
  FeedDeps,
  FeedDeps.of({ record: () => Effect.void }),
);
