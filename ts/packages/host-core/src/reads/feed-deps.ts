import { canonicalRouteInput, type FeedDep } from "@pe/host-contracts/agent";
import { Effect, Layer, Ref } from "effect";
import { FeedDeps, type ConsumedInput, type Flight } from "../services.ts";

export const makeFeedDepsCollector = Effect.fn("FeedDeps.makeCollector")(function* () {
  const ref = yield* Ref.make<ReadonlySet<FeedDep>>(new Set());
  const consumed = yield* Ref.make<ReadonlyMap<string, ConsumedInput>>(new Map());

  const service: FeedDeps["Service"] = FeedDeps.of({
    record: (dep) =>
      Ref.update(ref, (current) => {
        if (current.has(dep)) return current;
        const next = new Set(current);
        next.add(dep);
        return next;
      }),
    consume: (input) =>
      Ref.update(consumed, (current) => {
        const id = inputIdentity(input);
        if (current.has(id)) return current;
        return new Map(current).set(id, input);
      }),
  });

  const snapshot: Effect.Effect<ReadonlyArray<FeedDep>> = Ref.get(ref).pipe(
    Effect.map((deps) => [...deps].sort()),
  );
  const inputs: Effect.Effect<ReadonlyArray<ConsumedInput>> = Ref.get(consumed).pipe(
    Effect.map((all) => [...all].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, input]) => input)),
  );

  return { service, snapshot, inputs } as const;
});

export const collectFeedDeps = <A, E, R>(
  effect: Effect.Effect<A, E, R | FeedDeps>,
): Effect.Effect<Flight<A>, E, Exclude<R, FeedDeps>> =>
  Effect.gen(function* () {
    const collector = yield* makeFeedDepsCollector();
    const value = yield* effect.pipe(Effect.provideService(FeedDeps, collector.service));
    const deps = yield* collector.snapshot;
    const inputs = yield* collector.inputs;
    return { value, deps, inputs };
  });

const inputIdentity = ({ ref }: ConsumedInput): string =>
  canonicalRouteInput([ref.key, ref.revision, ref.sha256]);

export const recordFeedDep = (dep: FeedDep): Effect.Effect<void, never, FeedDeps> =>
  Effect.gen(function* () {
    const deps = yield* FeedDeps;
    yield* deps.record(dep);
  });

export const recordFeedDeps = (
  deps: ReadonlyArray<FeedDep>,
): Effect.Effect<void, never, FeedDeps> =>
  Effect.gen(function* () {
    const sink = yield* FeedDeps;
    for (const dep of deps) yield* sink.record(dep);
  });

export const FeedDepsNoopLayer: Layer.Layer<FeedDeps> = Layer.succeed(
  FeedDeps,
  FeedDeps.of({ record: () => Effect.void, consume: () => Effect.void }),
);
