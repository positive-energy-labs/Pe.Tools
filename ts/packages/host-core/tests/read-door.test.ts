/**
 * Gate 3 test suite for `@pe/host-core/reads` (`ReadDoor` + `FeedDeps` + `FactClock`).
 * Zero mocks: runs on real `InMemoryTestLayer` (`:memory:` SQLite, MemBlobStore, MemContentStore)
 * with real Effect fibers, `Deferred`, and two concurrent isolated host instances.
 */
import {
  documentKeySchema,
  feedDep,
  workKey,
  type Caller,
  type DocumentKey,
  type WorkKey,
} from "@pe/host-contracts/agent";
import { Context, Deferred, Effect, Exit, Fiber, Layer, Option, Ref, Scope } from "effect";
import { describe, expect } from "vite-plus/test";
import { z } from "zod";
import { effectTest } from "./effect-test.ts";
import {
  AuthorityDb,
  BlobStore,
  ContentStore,
  RequestIdentity,
  type BlobRef,
  type CacheCodec,
  type CacheKey,
  type Cached,
  type ContentAddress,
  type HistoryPoint,
  type Publication,
  type SettingTier,
  CheckpointHistory,
  FeedDeps,
  HeavyReadCache,
  HomeRead,
  ReadDoor,
  Refused,
  hostCoreLayer,
  RevitFleet,
  RevitRead,
  WorkRead,
  WorkWrite,
  writer,
  type ReadDefinition,
  type RevitSessionRef,
} from "../src/index.ts";
import {
  defineRead,
  FactClock,
  ReadDoorLive,
  ReadDoorMaxRetries,
  ReadRegistry,
  type RegisteredRead,
} from "../src/reads/index.ts";
import { createInMemoryTestLayer, peDbSchema } from "./in-memory-layer.ts";

const HUMAN_LOCAL: Caller = { kind: "human", via: "local" };
const PEA_CALLER: Caller = {
  kind: "pea",
  context: "mcp",
  thread: "thread-1",
  run: { thread: "thread-1", turn: "turn-1" },
};

const DOC_A: DocumentKey = documentKeySchema.parse("doc:a1b2c3d4e5f60718");
const WORK_A: WorkKey = { binding: "document", route: "duct-systems", target: DOC_A };

/** Build one isolated in-memory ReadDoor host backed by `InMemoryTestLayer` + real leaf services. */
function makeTestReadHost(options: {
  readonly definitions: ReadonlyArray<RegisteredRead<any, any>>;
  readonly maxRetries?: number;
  readonly onRevitRead?: () => Effect.Effect<void>;
  readonly initialWork?: ReadonlyMap<string, { readonly doc: unknown; readonly revision: number }>;
}) {
  const mem = createInMemoryTestLayer();
  const workMap = new Map(options.initialWork ?? []);
  const kept = new Map<string, Publication[]>();
  const points = new Map<
    string,
    {
      readonly point: HistoryPoint;
      readonly publications: ReadonlyArray<Publication>;
      readonly work: ReadonlyArray<{
        readonly key: WorkKey;
        readonly revision: number;
        readonly doc: unknown;
      }>;
    }
  >();
  let pointSeq = 0;

  const revitReadLayer = Layer.succeed(
    RevitRead,
    RevitRead.of({
      native: (key, args) =>
        Effect.gen(function* () {
          const deps = yield* FeedDeps;
          if (options.onRevitRead) yield* options.onRevitRead();
          const target = (args as { target?: { kind?: string; key?: DocumentKey } }).target;
          if (target?.kind === "document" && target.key) {
            yield* deps.record(feedDep.document(target.key));
          } else {
            yield* deps.record(feedDep.machine);
          }
          return { body: { echoed: key }, version: "v1" } as never;
        }),
      documents: Effect.gen(function* () {
        const deps = yield* FeedDeps;
        yield* deps.record(feedDep.inventory);
        return [];
      }),
    }),
  );

  const workReadLayer = Layer.succeed(
    WorkRead,
    WorkRead.of({
      get: (key) =>
        Effect.gen(function* () {
          const deps = yield* FeedDeps;
          const id = workKey(key);
          yield* deps.record(feedDep.work(id));
          return workMap.get(id) ?? { doc: {}, revision: 0 };
        }),
      history: () => Effect.succeed([]),
      list: Effect.succeed({ records: [], truncated: false }),
      landedMoves: Effect.succeed([]),
    }),
  );

  const homeReadLayer = Layer.effect(
    HomeRead,
    Effect.gen(function* () {
      const content = yield* ContentStore;
      return HomeRead.of({
        file: (at: ContentAddress) =>
          Effect.gen(function* () {
            const deps = yield* FeedDeps;
            yield* deps.record(feedDep.home(at.tier));
            return yield* content.read(at).pipe(
              Effect.mapError(
                (err) =>
                  new Refused({
                    problem: `home.${err.code}`,
                    status: 409,
                    message: `Home read failed: ${err.code}`,
                  }),
              ),
            );
          }),
        list: (under: ContentAddress) =>
          Effect.gen(function* () {
            const deps = yield* FeedDeps;
            yield* deps.record(feedDep.home(under.tier));
            return yield* content.list(under).pipe(
              Effect.mapError(
                (err) =>
                  new Refused({
                    problem: `home.${err.code}`,
                    status: 409,
                    message: `Home list failed: ${err.code}`,
                  }),
              ),
            );
          }),
        tiers: (owner, document) =>
          Effect.gen(function* () {
            const deps = yield* FeedDeps;
            yield* deps.record(feedDep.settings("user", owner));
            if (document) yield* deps.record(feedDep.settings("project", owner));
            yield* deps.record(feedDep.settings("firm", owner));
            const homes = yield* content.homes.pipe(Effect.orDie);
            const result: SettingTier[] = [];
            for (const home of homes) {
              const at: ContentAddress = {
                tier: home.tier,
                homeId: home.homeId,
                relPath: `Settings/${owner}.json`,
              };
              const found = yield* content.read(at).pipe(Effect.orDie);
              result.push({
                home,
                at,
                sha256: Option.isSome(found) ? found.value.sha256 : null,
                value: Option.isSome(found)
                  ? JSON.parse(new TextDecoder().decode(found.value.bytes))
                  : null,
                problem: null,
              });
            }
            return result;
          }),
        projectHome: () => Effect.succeed(Option.none()),
      });
    }),
  );

  const cacheMap = new Map<
    string,
    { readonly blob: BlobRef; readonly bytes: Uint8Array; readonly digest: CacheKey["digest"] }
  >();
  const heavyCacheLayer = Layer.effect(
    HeavyReadCache,
    Effect.gen(function* () {
      const blobs = yield* BlobStore;
      const cacheKeyStr = (key: CacheKey) => `${key.kind}:${key.scope}:${key.digest}`;
      return HeavyReadCache.of({
        getOrCompute: <A, R>(
          key: CacheKey,
          codec: CacheCodec<A>,
          compute: Effect.Effect<A, Refused, R>,
        ) =>
          Effect.gen(function* () {
            const existing = cacheMap.get(cacheKeyStr(key));
            if (existing) {
              return { value: codec.decode(existing.bytes), blob: existing.blob, reused: true };
            }
            const value = yield* compute;
            const bytes = codec.encode(value);
            const blob = yield* blobs
              .put(bytes)
              .pipe(
                Effect.mapError(
                  () =>
                    new Refused({ problem: "cache.io", status: 500, message: "Blob put failed" }),
                ),
              );
            cacheMap.set(cacheKeyStr(key), { blob, bytes, digest: key.digest });
            return { value, blob, reused: false };
          }),
        get: <A>(key: CacheKey, codec: CacheCodec<A>) =>
          Effect.sync(() => {
            const existing = cacheMap.get(cacheKeyStr(key));
            return existing
              ? Option.some<Cached<A>>({
                  value: codec.decode(existing.bytes),
                  blob: existing.blob,
                  reused: true,
                })
              : Option.none<Cached<A>>();
          }),
        put: <A>(key: CacheKey, codec: CacheCodec<A>, value: A) =>
          Effect.gen(function* () {
            const bytes = codec.encode(value);
            const blob = yield* blobs
              .put(bytes)
              .pipe(
                Effect.mapError(
                  () =>
                    new Refused({ problem: "cache.io", status: 500, message: "Blob put failed" }),
                ),
              );
            cacheMap.set(cacheKeyStr(key), { blob, bytes, digest: key.digest });
            return { value, blob, reused: false };
          }),
        latest: () => Effect.succeed(Option.none()),
        invalidateScope: (scope, kind) =>
          Effect.sync(() => {
            let removed = 0;
            for (const key of [...cacheMap.keys()]) {
              const prefix = kind ? `${kind}:${scope}:` : `:${scope}:`;
              if (kind ? key.startsWith(prefix) : key.includes(prefix)) {
                cacheMap.delete(key);
                removed++;
              }
            }
            return removed;
          }),
      });
    }),
  );

  const historyLayer = Layer.succeed(
    CheckpointHistory,
    CheckpointHistory.of({
      keep: (document, publication) =>
        Effect.sync(() => {
          const list = kept.get(document) ?? [];
          list.push(publication);
          kept.set(document, list);
        }),
      record: (document, reason) =>
        Effect.sync(() => {
          pointSeq += 1;
          const id = `pt-${pointSeq}`;
          const point: HistoryPoint = {
            id,
            document,
            seq: pointSeq,
            atMs: Date.now(),
            reason,
          };
          points.set(id, {
            point,
            publications: [...(kept.get(document) ?? [])],
            work: [],
          });
          return point;
        }),
      list: (document) =>
        Effect.sync(() =>
          [...points.values()]
            .map((entry) => entry.point)
            .filter((point) => point.document === document),
        ),
      at: (pointId) =>
        Effect.sync(() => {
          const found = points.get(pointId);
          return found ? Option.some(found) : Option.none();
        }),
    }),
  );

  const depsLayer = Layer.mergeAll(
    revitReadLayer,
    workReadLayer,
    homeReadLayer,
    heavyCacheLayer,
    historyLayer,
    FactClock.layer(),
    ReadRegistry.from(options.definitions),
  ).pipe(Layer.provideMerge(mem.layer));

  const baseDoorLayer = ReadDoorLive.pipe(Layer.provideMerge(depsLayer));
  const doorLayer =
    options.maxRetries !== undefined
      ? baseDoorLayer.pipe(Layer.provide(Layer.succeed(ReadDoorMaxRetries, options.maxRetries)))
      : baseDoorLayer;

  return { layer: doorLayer, controls: mem.controls };
}

const withCaller = <A, E, R>(caller: Caller, requestId: string, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provideService(RequestIdentity, { requestId, caller, readOnly: false }));

describe("@pe/host-core/reads ReadDoor (Gate 3)", () => {
  effectTest(
    "shares one flight across concurrent callers and delivers full { value, deps } to every joiner",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const runs = yield* Ref.make(0);

        const def = defineRead({
          key: "test.shared",
          input: z.object({ target: documentKeySchema }),
          run: ({ target }) =>
            Effect.gen(function* () {
              yield* Ref.update(runs, (n) => n + 1);
              const work = yield* WorkRead;
              const homes = yield* HomeRead;
              yield* work.get(WORK_A);
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
              yield* homes.tiers("ducts", target);
              return { ok: true, target };
            }),
        });

        const host = makeTestReadHost({ definitions: [def] });

        const { r1, r2, r3, count } = yield* Effect.gen(function* () {
          const door = yield* ReadDoor;
          const f1 = yield* Effect.forkChild(
            withCaller(
              HUMAN_LOCAL,
              "req-1",
              door.value({ read: "test.shared", args: { target: DOC_A } }),
            ),
          );
          yield* Deferred.await(started);

          // Second concurrent caller joins the in-flight evaluation AFTER work.get already ran.
          const f2 = yield* Effect.forkChild(
            withCaller(
              HUMAN_LOCAL,
              "req-2",
              door.value({ read: "test.shared", args: { target: DOC_A } }),
            ),
          );
          // Different caller MUST NOT join human's flight.
          const f3 = yield* Effect.forkChild(
            withCaller(
              PEA_CALLER,
              "req-3",
              door.value({ read: "test.shared", args: { target: DOC_A } }),
            ),
          );

          yield* Effect.yieldNow;
          yield* Deferred.succeed(release, undefined);

          const [a1, a2, a3] = yield* Effect.all([Fiber.join(f1), Fiber.join(f2), Fiber.join(f3)]);
          return { r1: a1, r2: a2, r3: a3, count: yield* Ref.get(runs) };
        }).pipe(Effect.provide(host.layer));

        // Human joiners shared 1 flight; Pea ran its own flight => 2 total evaluations, not 3.
        expect(count).toBe(2);
        expect(r1.value).toEqual({ ok: true, target: DOC_A });
        expect(r2.value).toEqual(r1.value);
        expect(r3.value).toEqual(r1.value);
        // Late joiner r2 received EVERY dep (both work dep recorded before join AND settings deps after).
        expect(r2.deps).toEqual(r1.deps);
        expect(r2.deps).toContain(feedDep.work(workKey(WORK_A)));
        expect(r2.deps).toContain(feedDep.settings("user", "ducts"));
        expect(r2.deps).toContain(feedDep.settings("project", "ducts"));
        expect(r2.deps).toContain(feedDep.settings("firm", "ducts"));
      }),
  );

  effectTest("propagates nested read deps into the outer read via ReadDoor.nested", () =>
    Effect.gen(function* () {
      const childDef: ReadDefinition<{ readonly owner: string }, { readonly tiersCount: number }> =
        {
          key: "test.child.tiers",
          run: ({ owner }) =>
            Effect.gen(function* () {
              const homes = yield* HomeRead;
              const tiers = yield* homes.tiers(owner, DOC_A);
              return { tiersCount: tiers.length };
            }),
        };

      const innerRuns = yield* Ref.make(0);
      const countedChild: ReadDefinition<
        { readonly owner: string },
        { readonly tiersCount: number }
      > = {
        key: "test.child.counted",
        run: (input) =>
          Effect.gen(function* () {
            yield* Ref.update(innerRuns, (n) => n + 1);
            return yield* childDef.run(input);
          }),
      };

      let doorRef: ReadDoor["Service"] | undefined;
      const outer = defineRead({
        key: "test.outer",
        input: z.object({ owner: z.string() }),
        run: ({ owner }) =>
          Effect.gen(function* () {
            const work = yield* WorkRead;
            const w = yield* work.get(WORK_A);
            const child = yield* doorRef!.nested(countedChild, { owner });
            return { revision: w.revision, tiersCount: child.tiersCount };
          }),
      });

      const host = makeTestReadHost({ definitions: [outer] });
      const { answer, count } = yield* Effect.gen(function* () {
        doorRef = yield* ReadDoor;
        const result = yield* withCaller(
          HUMAN_LOCAL,
          "req-nested",
          doorRef.value({ read: "test.outer", args: { owner: "ducts" } }),
        );
        return { answer: result, count: yield* Ref.get(innerRuns) };
      }).pipe(Effect.provide(host.layer));

      expect(count).toBe(1);
      expect(answer.value).toEqual({ revision: 0, tiersCount: 2 });
      expect(answer.deps).toContain(feedDep.work(workKey(WORK_A)));
      expect(answer.deps).toContain(feedDep.settings("user", "ducts"));
      expect(answer.deps).toContain(feedDep.settings("project", "ducts"));
      expect(answer.deps).toContain(feedDep.settings("firm", "ducts"));
    }),
  );

  effectTest(
    "retries on FactClock drift, succeeds if stable, and fails 409 read.refresh-needed when drift persists",
    () =>
      Effect.gen(function* () {
        // 1. Transient drift: moves once during attempt 1, stable on attempt 2 -> succeeds!
        const attempts1 = yield* Ref.make(0);
        let clock1: FactClock["Service"] | undefined;
        const transientDef = defineRead({
          key: "test.transient-drift",
          input: z.object({}),
          run: () =>
            Effect.gen(function* () {
              const attempt = yield* Ref.updateAndGet(attempts1, (n) => n + 1);
              const work = yield* WorkRead;
              yield* work.get(WORK_A);
              if (attempt === 1) {
                yield* clock1!.commit(feedDep.work(workKey(WORK_A)));
              }
              return { attempt };
            }),
        });
        const host1 = makeTestReadHost({ definitions: [transientDef], maxRetries: 2 });
        const transientResult = yield* Effect.gen(function* () {
          clock1 = yield* FactClock;
          const door = yield* ReadDoor;
          const answer = yield* withCaller(
            HUMAN_LOCAL,
            "req-transient",
            door.value({ read: "test.transient-drift", args: {} }),
          );
          return { answer, totalAttempts: yield* Ref.get(attempts1) };
        }).pipe(Effect.provide(host1.layer));

        expect(transientResult.totalAttempts).toBe(2);
        expect(transientResult.answer.value).toEqual({ attempt: 2 });
        expect(transientResult.answer.seq).toBe(1);

        // 2. Persistent drift: moves on every attempt -> retries bounded times then fails 409 read.refresh-needed!
        const attempts2 = yield* Ref.make(0);
        let clock2: FactClock["Service"] | undefined;
        const persistentDef = defineRead({
          key: "test.persistent-drift",
          input: z.object({}),
          run: () =>
            Effect.gen(function* () {
              const attempt = yield* Ref.updateAndGet(attempts2, (n) => n + 1);
              const work = yield* WorkRead;
              yield* work.get(WORK_A);
              yield* clock2!.commit(feedDep.work(workKey(WORK_A)));
              return { attempt };
            }),
        });
        const host2 = makeTestReadHost({ definitions: [persistentDef], maxRetries: 2 });
        const persistentResult = yield* Effect.gen(function* () {
          clock2 = yield* FactClock;
          const door = yield* ReadDoor;
          const outcome = yield* Effect.result(
            withCaller(
              HUMAN_LOCAL,
              "req-persistent",
              door.value({ read: "test.persistent-drift", args: {} }),
            ),
          );
          return { outcome, totalAttempts: yield* Ref.get(attempts2) };
        }).pipe(Effect.provide(host2.layer));

        expect(persistentResult.totalAttempts).toBe(3); // initial + 2 retries
        expect(persistentResult.outcome._tag).toBe("Failure");
        if (persistentResult.outcome._tag === "Failure") {
          expect(persistentResult.outcome.failure).toBeInstanceOf(Refused);
          expect(persistentResult.outcome.failure.status).toBe(409);
          expect(persistentResult.outcome.failure.problem).toBe("read.refresh-needed");
        }
      }),
  );

  effectTest("delegates ?at= strictly to CheckpointHistory with zero live re-reads", () =>
    Effect.gen(function* () {
      const liveCount = yield* Ref.make(0);
      const def = defineRead({
        key: "test.historical",
        input: z.object({ target: documentKeySchema }),
        run: ({ target }) =>
          Effect.gen(function* () {
            const n = yield* Ref.updateAndGet(liveCount, (c) => c + 1);
            const revit = yield* RevitRead;
            yield* revit.documents;
            return { target, generation: n };
          }),
      });
      const host = makeTestReadHost({ definitions: [def] });
      const { live, fromHistory, missing, totalLiveRuns } = yield* Effect.gen(function* () {
        const door = yield* ReadDoor;
        const history = yield* CheckpointHistory;

        // 1. Live read (also automatically kept off the live read path).
        const first = yield* withCaller(
          HUMAN_LOCAL,
          "req-live",
          door.value({ read: "test.historical", args: { target: DOC_A } }),
        );
        const point = yield* history.record(DOC_A, { kind: "captured" });

        // 2. Historical ?at= read MUST return saved answer without re-running `def`.
        const saved = yield* withCaller(
          HUMAN_LOCAL,
          "req-at",
          door.value({ read: "test.historical", args: { target: DOC_A }, at: point.id }),
        );

        // 3. Unknown ?at= point fails 409 history.unavailable.
        const absent = yield* Effect.result(
          withCaller(
            HUMAN_LOCAL,
            "req-missing",
            door.value({
              read: "test.historical",
              args: { target: DOC_A },
              at: "pt-does-not-exist",
            }),
          ),
        );

        return {
          live: first,
          fromHistory: saved,
          missing: absent,
          totalLiveRuns: yield* Ref.get(liveCount),
        };
      }).pipe(Effect.provide(host.layer));

      expect(totalLiveRuns).toBe(1);
      expect(fromHistory).toEqual(live);
      expect(missing._tag).toBe("Failure");
      if (missing._tag === "Failure") {
        expect(missing.failure.status).toBe(409);
        expect(missing.failure.problem).toBe("history.unavailable");
      }
    }),
  );

  effectTest(
    "P-038(c): ?at= matches kept publications after input schema normalization (defaults and reordered keys)",
    () =>
      Effect.gen(function* () {
        const liveCount = yield* Ref.make(0);
        const def = defineRead({
          key: "test.historical-defaults",
          input: z.object({
            target: documentKeySchema,
            mode: z.enum(["fast", "full"]).default("fast"),
            limit: z.number().int().positive().default(10),
          }),
          run: ({ target, mode, limit }) =>
            Effect.gen(function* () {
              const n = yield* Ref.updateAndGet(liveCount, (c) => c + 1);
              return { target, mode, limit, generation: n };
            }),
        });
        const host = makeTestReadHost({ definitions: [def] });
        const { live, withOmittedDefaults, withReorderedKeys, withDifferentMode, totalLiveRuns } =
          yield* Effect.gen(function* () {
            const door = yield* ReadDoor;
            const history = yield* CheckpointHistory;

            // Live read omits `mode` and `limit`, so `history.keep` stores normalized args with defaults.
            const first = yield* withCaller(
              HUMAN_LOCAL,
              "req-live-defaults",
              door.value({ read: "test.historical-defaults", args: { target: DOC_A } }),
            );
            const point = yield* history.record(DOC_A, { kind: "captured" });

            // 1. ?at= with omitted defaults must normalize to the same argsKey and hit the kept publication.
            const omitted = yield* withCaller(
              HUMAN_LOCAL,
              "req-at-omitted",
              door.value({
                read: "test.historical-defaults",
                args: { target: DOC_A },
                at: point.id,
              }),
            );

            // 2. ?at= with reordered keys and partial explicit defaults must also hit the kept publication.
            const reordered = yield* withCaller(
              HUMAN_LOCAL,
              "req-at-reordered",
              door.value({
                read: "test.historical-defaults",
                args: { limit: 10, target: DOC_A, mode: "fast" },
                at: point.id,
              }),
            );

            // 3. ?at= with a genuinely different arg value must still miss (409 history.unavailable).
            const different = yield* Effect.result(
              withCaller(
                HUMAN_LOCAL,
                "req-at-different",
                door.value({
                  read: "test.historical-defaults",
                  args: { target: DOC_A, mode: "full" },
                  at: point.id,
                }),
              ),
            );

            return {
              live: first,
              withOmittedDefaults: omitted,
              withReorderedKeys: reordered,
              withDifferentMode: different,
              totalLiveRuns: yield* Ref.get(liveCount),
            };
          }).pipe(Effect.provide(host.layer));

        expect(totalLiveRuns).toBe(1);
        expect(withOmittedDefaults).toEqual(live);
        expect(withReorderedKeys).toEqual(live);
        expect(withDifferentMode._tag).toBe("Failure");
        if (withDifferentMode._tag === "Failure") {
          expect(withDifferentMode.failure.status).toBe(409);
          expect(withDifferentMode.failure.problem).toBe("history.unavailable");
        }
      }),
  );

  effectTest("isolates two concurrent ReadDoor instances completely in one process", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const defA = defineRead({
          key: "test.iso",
          input: z.object({}),
          run: () =>
            Effect.gen(function* () {
              const work = yield* WorkRead;
              const row = yield* work.get(WORK_A);
              return { host: "A", doc: row.doc };
            }),
        });
        const defB = defineRead({
          key: "test.iso",
          input: z.object({}),
          run: () =>
            Effect.gen(function* () {
              const work = yield* WorkRead;
              const row = yield* work.get(WORK_A);
              return { host: "B", doc: row.doc };
            }),
        });

        const hostA = makeTestReadHost({
          definitions: [defA],
          initialWork: new Map([[workKey(WORK_A), { doc: { marker: "alpha" }, revision: 1 }]]),
        });
        const hostB = makeTestReadHost({
          definitions: [defB],
          initialWork: new Map([[workKey(WORK_A), { doc: { marker: "beta" }, revision: 9 }]]),
        });

        const scopeA = yield* Scope.make();
        const scopeB = yield* Scope.make();
        const ctxA = yield* Layer.buildWithScope(hostA.layer, scopeA);
        const ctxB = yield* Layer.buildWithScope(hostB.layer, scopeB);

        const clockA = Context.get(ctxA, FactClock);
        const doorA = Context.get(ctxA, ReadDoor);
        const clockB = Context.get(ctxB, FactClock);
        const doorB = Context.get(ctxB, ReadDoor);

        // Advancing Host A's FactClock MUST NOT affect Host B's seq.
        yield* clockA.commit(feedDep.machine);
        yield* clockA.commit(feedDep.machine);

        const [ansA, ansB] = yield* Effect.all([
          withCaller(HUMAN_LOCAL, "req-a", doorA.value({ read: "test.iso", args: {} })),
          withCaller(HUMAN_LOCAL, "req-b", doorB.value({ read: "test.iso", args: {} })),
        ]);

        const seqA = yield* clockA.last;
        const seqB = yield* clockB.last;

        yield* Scope.close(scopeA, Exit.void);
        yield* Scope.close(scopeB, Exit.void);

        expect(seqA).toBe(2);
        expect(seqB).toBe(0);
        expect(ansA.seq).toBe(2);
        expect(ansB.seq).toBe(0);
        expect(ansA.value).toEqual({ host: "A", doc: { marker: "alpha" } });
        expect(ansB.value).toEqual({ host: "B", doc: { marker: "beta" } });
      }),
    ),
  );

  effectTest(
    "survives starter interruption while another waiter stays, and interrupts flight when last waiter leaves",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const interrupted = yield* Deferred.make<void>();

        const def = defineRead({
          key: "test.cancel",
          input: z.object({ mode: z.enum(["stay", "abort"]) }),
          run: ({ mode }) =>
            Effect.gen(function* () {
              const work = yield* WorkRead;
              yield* work.get(WORK_A);
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
              return { mode };
            }).pipe(
              Effect.onInterrupt(() =>
                mode === "abort"
                  ? Deferred.succeed(interrupted, undefined).pipe(Effect.asVoid)
                  : Effect.void,
              ),
            ),
        });

        const host = makeTestReadHost({ definitions: [def] });
        yield* Effect.gen(function* () {
          const door = yield* ReadDoor;
          // Case 1: starter interrupted while joiner stays -> joiner still gets full { value, deps }.
          const f1 = yield* Effect.forkChild(
            withCaller(
              HUMAN_LOCAL,
              "req-s1",
              door.value({ read: "test.cancel", args: { mode: "stay" } }),
            ),
          );
          yield* Deferred.await(started);
          const f2 = yield* Effect.forkChild(
            withCaller(
              HUMAN_LOCAL,
              "req-s2",
              door.value({ read: "test.cancel", args: { mode: "stay" } }),
            ),
            { startImmediately: true },
          );
          yield* Fiber.interrupt(f1);
          yield* Deferred.succeed(release, undefined);
          const ans = yield* Fiber.join(f2);
          expect(ans.value).toEqual({ mode: "stay" });
          expect(ans.deps).toContain(feedDep.work(workKey(WORK_A)));
        }).pipe(Effect.provide(host.layer));

        // Case 2: lone waiter interrupted -> underlying flight scope is interrupted cleanly.
        const started2 = yield* Deferred.make<void>();
        const interrupted2 = yield* Deferred.make<void>();
        const abortDef = defineRead({
          key: "test.abort",
          input: z.object({}),
          run: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started2, undefined);
              return yield* Effect.never;
            }).pipe(
              Effect.onInterrupt(() =>
                Deferred.succeed(interrupted2, undefined).pipe(Effect.asVoid),
              ),
            ),
        });
        const host2 = makeTestReadHost({ definitions: [abortDef] });
        yield* Effect.gen(function* () {
          const door = yield* ReadDoor;
          const lone = yield* Effect.forkChild(
            withCaller(HUMAN_LOCAL, "req-lone", door.value({ read: "test.abort", args: {} })),
          );
          yield* Deferred.await(started2);
          yield* Fiber.interrupt(lone);
          yield* Deferred.await(interrupted2);
        }).pipe(Effect.provide(host2.layer));
      }),
  );

  effectTest(
    "P-049: WorkWrite.put advances FactClock immediately so ReadDoor retries and sees the new Work",
    () =>
      Effect.gen(function* () {
        const paused = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let attempts = 0;

        const workReadDef = defineRead({
          key: "test.p049.work",
          input: z.object({}),
          run: () =>
            Effect.gen(function* () {
              attempts += 1;
              const work = yield* WorkRead;
              const got = yield* work.get(WORK_A);
              if (attempts === 1) {
                yield* Deferred.succeed(paused, undefined);
                yield* Deferred.await(release);
              }
              return { revision: got.revision, doc: got.doc };
            }),
        });

        const mem = createInMemoryTestLayer();
        const fullLayer = hostCoreLayer({ reads: [workReadDef], readDoorMaxRetries: 1 }).pipe(
          Layer.provideMerge(mem.layer),
        );

        yield* Effect.gen(function* () {
          const door = yield* ReadDoor;
          const workWrite = yield* WorkWrite;
          const ownerId = { requestId: "p049-write", caller: HUMAN_LOCAL, readOnly: false };
          const ownerWriter = yield* writer(ownerId);

          // Start a read that reads WORK_A (revision 0) and pauses mid-flight.
          const readFiber = yield* Effect.forkChild(
            withCaller(HUMAN_LOCAL, "p049-read", door.value({ read: "test.p049.work", args: {} })),
          );
          yield* Deferred.await(paused);

          // Commit a WorkWrite on WORK_A while the read is in flight: FactClock MUST advance
          // immediately on commit so ReadDoor detects drift and retries to see revision 1!
          yield* workWrite.put(
            WORK_A,
            { doc: { value: "fresh" }, expectedRevision: 0 },
            ownerWriter,
          );
          yield* Deferred.succeed(release, undefined);

          const answer = yield* Fiber.join(readFiber);
          expect(attempts).toBe(2);
          expect(answer.value).toEqual({ revision: 1, doc: { value: "fresh" } });
        }).pipe(Effect.provide(fullLayer));
      }),
  );

  effectTest(
    "P-074 (S1): ReadDoor.value stamps answer.seq from host_fact feedSeq, not internal FactClock counter, so subsequent /feed facts invalidate it",
    () =>
      Effect.gen(function* () {
        const settingsReadDef = defineRead({
          key: "test.s1.settings",
          input: z.object({}),
          run: () =>
            Effect.gen(function* () {
              const deps = yield* FeedDeps;
              yield* deps.record(feedDep.settings("user", "toolbar"));
              return { ribbon: "v1" };
            }),
        });

        const mem = createInMemoryTestLayer();
        const fullLayer = hostCoreLayer({ reads: [settingsReadDef] }).pipe(
          Layer.provideMerge(mem.layer),
        );

        yield* Effect.gen(function* () {
          const door = yield* ReadDoor;
          const clock = yield* FactClock;
          const db = yield* AuthorityDb;

          // Seed 1 host_fact row so feedSeq = 1, then advance internal FactClock counter past it
          // without inserting host_fact rows (internal clock = 6, host_fact max seq = 1).
          const seededSeq = yield* db.tx(
            "s1-seed-fact",
            (tx) =>
              tx
                .insert(peDbSchema.hostFact)
                .values({
                  kind: "reading",
                  runRef: null,
                  payloadJson: JSON.stringify({
                    kind: "reading",
                    key: "shell",
                    dep: feedDep.shell,
                  }),
                  createdMs: Date.now(),
                })
                .returning({ seq: peDbSchema.hostFact.seq })
                .get()!.seq,
          );
          expect(seededSeq).toBe(1);
          for (let i = 0; i < 5; i++) {
            clock.commitSync(feedDep.shell);
          }
          expect(yield* clock.last).toBeGreaterThan(seededSeq);
          expect(yield* clock.externalSeq).toBe(seededSeq);

          // Held read MUST return feedSeq (1), NOT internal clock seq (6)!
          const held = yield* withCaller(
            HUMAN_LOCAL,
            "s1-read",
            door.value({ read: "test.s1.settings", args: {} }),
          );
          expect(held.seq).toBe(seededSeq);

          // Next real /feed fact lands at seq = 2: MUST satisfy fact.seq > held.seq!
          const nextFactSeq = yield* db.tx(
            "s1-next-fact",
            (tx) =>
              tx
                .insert(peDbSchema.hostFact)
                .values({
                  kind: "reading",
                  runRef: null,
                  payloadJson: JSON.stringify({
                    kind: "reading",
                    key: "settings.machine",
                    dep: feedDep.settings("user", "toolbar"),
                  }),
                  createdMs: Date.now(),
                })
                .returning({ seq: peDbSchema.hostFact.seq })
                .get()!.seq,
          );
          expect(nextFactSeq).toBeGreaterThan(held.seq);
        }).pipe(Effect.provide(fullLayer));
      }),
  );

  effectTest(
    "P-082 (FL2/FL4/FL5): metadata-only roster changes (title/isActive/projectHome), document-changed, and session-set changes each invalidate inventory",
    () =>
      Effect.gen(function* () {
        const makeSession = (sessionId: string): RevitSessionRef => ({
          sessionId,
          process: {
            id: 1001,
            startUtcUnixMs: 1_700_000_000_000,
            instanceId: `inst-${sessionId}`,
          },
          year: 2026,
          sdkSessionId: `sdk-${sessionId}`,
          buildStamp: "test",
          selector: { lane: "dev", serviceName: "test", sourceRoot: null, installedRoot: null },
        });
        const fence = { incarnationId: "inc-fl", openId: "open-fl-1", keyEpoch: 1 };
        const frame = (
          seq: number,
          doc: {
            readonly title: string;
            readonly isActive: boolean;
            readonly projectHome: string | null;
            readonly changeRevision: number;
          },
          event = "snapshot",
        ) =>
          JSON.stringify({
            event,
            incarnationId: fence.incarnationId,
            seq,
            documents: [
              {
                openId: fence.openId,
                key: DOC_A,
                fence,
                title: doc.title,
                isActive: doc.isActive,
                isFamilyDocument: false,
                projectHome: doc.projectHome,
                changeRevision: doc.changeRevision,
              },
            ],
          });

        const inventoryReadDef = defineRead({
          key: "test.fl.inventory",
          input: z.object({}),
          run: () =>
            Effect.gen(function* () {
              const revit = yield* RevitRead;
              const docs = yield* revit.documents;
              return {
                count: docs.length,
                titles: docs.map((d) => d.title),
                active: docs.map((d) => d.isActive),
                homes: docs.map((d) => d.projectHome ?? null),
                revisions: docs.map((d) => d.changeRevision),
              };
            }),
        });

        const waitUntilMoved = (
          clock: FactClock["Service"],
          sinceSeq: number,
          dep: ReturnType<typeof feedDep.document> | typeof feedDep.inventory,
        ) =>
          Effect.gen(function* () {
            for (let i = 0; i < 80; i++) {
              if (yield* clock.moved(sinceSeq, [dep])) return true;
              yield* Effect.yieldNow;
            }
            return yield* clock.moved(sinceSeq, [dep]);
          });

        const mem = createInMemoryTestLayer();
        const fullLayer = hostCoreLayer({ reads: [inventoryReadDef] }).pipe(
          Layer.provideMerge(mem.layer),
        );

        yield* Effect.gen(function* () {
          const clock = yield* FactClock;
          const fleet = yield* RevitFleet;
          const door = yield* ReadDoor;

          const s1 = makeSession("session-fl-1");
          yield* mem.controls.revit.setRoster({ sessions: [s1], complete: true });
          // Wait for RevitFleet to adopt s1 and subscribe to its event stream before pushing frames.
          for (let i = 0; i < 40; i++) {
            if ((yield* fleet.roster).sessions.length === 1) break;
            yield* Effect.yieldNow;
          }
          for (let i = 0; i < 8; i++) yield* Effect.yieldNow;

          const baseDoc = {
            title: "Hospital.rvt",
            isActive: true,
            projectHome: "/projects/a",
            changeRevision: 1,
          };
          yield* mem.controls.revit.pushEvent(s1.sessionId, frame(0, baseDoc));

          // Wait for initial roster with DOC_A to settle on fleet + FactClock.
          for (let i = 0; i < 80; i++) {
            const roster = yield* fleet.roster;
            if (roster.documents.length === 1 && (yield* clock.last) > 0) break;
            yield* Effect.yieldNow;
          }
          expect((yield* fleet.roster).documents).toHaveLength(1);

          // FL2(a): Duplicate identical snapshot MUST NOT spuriously move inventory.
          const beforeDup = yield* clock.last;
          yield* mem.controls.revit.pushEvent(s1.sessionId, frame(1, baseDoc));
          for (let i = 0; i < 16; i++) yield* Effect.yieldNow;
          expect(yield* clock.moved(beforeDup, [feedDep.inventory])).toBe(false);

          // FL2(b): Metadata-only `title` change invalidates `inventory` (same fence & changeRevision).
          const beforeTitle = yield* clock.last;
          const afterTitleDoc = { ...baseDoc, title: "Hospital-Renamed.rvt" };
          yield* mem.controls.revit.pushEvent(s1.sessionId, frame(2, afterTitleDoc));
          expect(yield* waitUntilMoved(clock, beforeTitle, feedDep.inventory)).toBe(true);
          expect(yield* clock.moved(beforeTitle, [feedDep.document(DOC_A)])).toBe(false);
          const ansTitle = yield* withCaller(
            HUMAN_LOCAL,
            "fl2-title",
            door.value({ read: "test.fl.inventory", args: {} }),
          );
          expect(ansTitle.value).toMatchObject({ titles: ["Hospital-Renamed.rvt"] });

          // FL2(c): Metadata-only `isActive` change invalidates `inventory`.
          const beforeActive = yield* clock.last;
          const afterActiveDoc = { ...afterTitleDoc, isActive: false };
          yield* mem.controls.revit.pushEvent(s1.sessionId, frame(3, afterActiveDoc));
          expect(yield* waitUntilMoved(clock, beforeActive, feedDep.inventory)).toBe(true);
          expect(yield* clock.moved(beforeActive, [feedDep.document(DOC_A)])).toBe(false);

          // FL2(d): Metadata-only `projectHome` change invalidates `inventory`.
          const beforeHome = yield* clock.last;
          const afterHomeDoc = { ...afterActiveDoc, projectHome: "/projects/b" };
          yield* mem.controls.revit.pushEvent(s1.sessionId, frame(4, afterHomeDoc));
          expect(yield* waitUntilMoved(clock, beforeHome, feedDep.inventory)).toBe(true);
          expect(yield* clock.moved(beforeHome, [feedDep.document(DOC_A)])).toBe(false);

          // FL4: `document-changed` (same opening, incremented changeRevision) invalidates BOTH
          // `inventory` AND `document(DOC_A)`!
          const beforeChange = yield* clock.last;
          const afterChangeDoc = { ...afterHomeDoc, changeRevision: 2 };
          yield* mem.controls.revit.pushEvent(
            s1.sessionId,
            frame(5, afterChangeDoc, "DocumentChanged"),
          );
          expect(yield* waitUntilMoved(clock, beforeChange, feedDep.inventory)).toBe(true);
          expect(yield* waitUntilMoved(clock, beforeChange, feedDep.document(DOC_A))).toBe(true);
          const ansChange = yield* withCaller(
            HUMAN_LOCAL,
            "fl4-change",
            door.value({ read: "test.fl.inventory", args: {} }),
          );
          expect(ansChange.value).toMatchObject({ revisions: [2] });

          // FL5(a): Session-set addition (with 0 documents) invalidates `inventory`.
          const beforeAddSession = yield* clock.last;
          const s2 = makeSession("session-fl-2");
          yield* mem.controls.revit.addSession(s2);
          expect(yield* waitUntilMoved(clock, beforeAddSession, feedDep.inventory)).toBe(true);

          // FL5(b): Roster `complete` transition (`true` -> `false`) invalidates `inventory`.
          const beforeIncomplete = yield* clock.last;
          yield* mem.controls.revit.setRoster({ sessions: [s1, s2], complete: false });
          expect(yield* waitUntilMoved(clock, beforeIncomplete, feedDep.inventory)).toBe(true);

          // FL5(c): Session removal invalidates `inventory`.
          const beforeRemoveSession = yield* clock.last;
          yield* mem.controls.revit.setRoster({ sessions: [s1], complete: true });
          expect(yield* waitUntilMoved(clock, beforeRemoveSession, feedDep.inventory)).toBe(true);
        }).pipe(Effect.provide(fullLayer));
      }),
  );
});
