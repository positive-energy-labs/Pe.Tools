import {
  documentKeySchema,
  feedDep,
  workKey,
  type Caller,
  type DocumentKey,
  type WorkKey,
} from "@pe/host-contracts/agent";
import { Context, Deferred, Effect, Exit, Fiber, Layer, Ref, Scope } from "effect";
import { openCoreLayer } from "./open-work-routes.ts";
import { describe, expect } from "vite-plus/test";
import { z } from "zod";
import { heavyReadCacheLayer } from "../src/cache/index.ts";
import { homeReadLayer } from "../src/homes/index.ts";
import { checkpointHistoryLayer } from "../src/history/index.ts";
import { workRoutesLayer } from "../src/journal/index.ts";
import { Readings } from "../src/readings/index.ts";
import { rehearsalOutcomesLayer } from "../src/rehearsal/index.ts";
import { designSelectionResolverLayer } from "../src/selection/index.ts";
import { spaceObservationsLayer } from "../src/space/index.ts";
import { SSE_EVENT_TYPES } from "@positive-energy/sdk-client/protocol";
import { effectTest } from "./effect-test.ts";
import {
  AuthorityDb,
  RequestIdentity,
  CheckpointHistory,
  FeedDeps,
  HomeRead,
  ReadDoor,
  Refused,
  RevitFleet,
  RevitRead,
  WorkRead,
  WorkWrite,
  writer,
  NestedRead,
  sha256Hex,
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
import {
  createInMemoryTestLayer,
  makeSseEvent,
  makeTrackedDoc,
  peDbSchema,
} from "./in-memory-layer.ts";

const HUMAN_LOCAL: Caller = { kind: "human", via: "local" };
const PEA_CALLER: Caller = {
  kind: "pea",
  context: "mcp",
  thread: "thread-1",
  run: { thread: "thread-1", turn: "turn-1" },
};

const DOC_A: DocumentKey = documentKeySchema.parse("doc:a1b2c3d4e5f60718");
const WORK_A: WorkKey = { binding: "document", route: "duct-systems", target: DOC_A };

function makeTestReadHost(options: {
  readonly definitions: ReadonlyArray<RegisteredRead<any, any>>;
  readonly maxRetries?: number;
  readonly onRevitRead?: () => Effect.Effect<void>;
  readonly initialWork?: { readonly marker: string };
}) {
  const mem = createInMemoryTestLayer();

  const echo = (key: string, args: unknown) =>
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
    });
  const revitReadLayer = Layer.succeed(
    RevitRead,
    RevitRead.of({
      native: echo,
      documents: Effect.gen(function* () {
        const deps = yield* FeedDeps;
        yield* deps.record(feedDep.inventory);
        return [];
      }),
    }),
  );

  const workReadLayer = Layer.effect(
    WorkRead,
    Effect.gen(function* () {
      if (options.initialWork) {
        const by = yield* writer({
          requestId: "initial",
          caller: HUMAN_LOCAL,
          readOnly: false,
        }).pipe(Effect.orDie);
        yield* (yield* WorkWrite)
          .put(WORK_A, { doc: options.initialWork, expectedRevision: 0 }, by)
          .pipe(Effect.orDie);
      }
      return yield* WorkRead;
    }),
  ).pipe(Layer.provide(openCoreLayer()));

  const clock = FactClock.layer();
  const historyLayer = designSelectionResolverLayer.pipe(
    Layer.provideMerge(
      checkpointHistoryLayer.pipe(
        Layer.provideMerge(rehearsalOutcomesLayer.pipe(Layer.provideMerge(spaceObservationsLayer))),
      ),
    ),
    Layer.provideMerge(workRoutesLayer),
    Layer.provideMerge(clock),
  );

  const depsLayer = Layer.mergeAll(
    revitReadLayer,
    workReadLayer,
    homeReadLayer(),
    heavyReadCacheLayer,
    historyLayer,
    clock,
    ReadRegistry.from(options.definitions),
    Readings.layer,
  ).pipe(Layer.provideMerge(mem.layer));

  const baseDoorLayer = ReadDoorLive.pipe(Layer.provideMerge(depsLayer));
  const doorLayer =
    options.maxRetries !== undefined
      ? baseDoorLayer.pipe(Layer.provide(Layer.succeed(ReadDoorMaxRetries, options.maxRetries)))
      : baseDoorLayer;

  return { layer: doorLayer, controls: mem.controls };
}

const savedAt = (id: string) => ({
  document: DOC_A,
  target: { kind: "point" as const, id },
  intent: "saved" as const,
  origin: { kind: "observed" as const },
});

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

          const f2 = yield* Effect.forkChild(
            withCaller(
              HUMAN_LOCAL,
              "req-2",
              door.value({ read: "test.shared", args: { target: DOC_A } }),
            ),
          );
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

        expect(count).toBe(2);
        expect(r1.value).toEqual({ ok: true, target: DOC_A });
        expect(r2.value).toEqual(r1.value);
        expect(r3.value).toEqual(r1.value);
        expect(r2.deps).toEqual(r1.deps);
        expect(r2.deps).toContain(feedDep.work(workKey(WORK_A)));
        expect(r2.deps).toContain(feedDep.settings("user", "ducts"));
        expect(r2.deps).toContain(feedDep.settings("project", "ducts"));
        expect(r2.deps).toContain(feedDep.settings("firm", "ducts"));
      }),
  );

  effectTest("propagates nested read deps into the outer read via ReadDoor.nested", () =>
    Effect.gen(function* () {
      const child = {
        key: "test.child.counted",
        input: z.object({ owner: z.string() }),
        data: z.object({ tiersCount: z.number() }),
      };
      const innerRuns = yield* Ref.make(0);
      const countedChild = defineRead(child, ({ owner }) =>
        Effect.gen(function* () {
          yield* Ref.update(innerRuns, (n) => n + 1);
          const tiers = yield* (yield* HomeRead).tiers(owner, DOC_A);
          return { tiersCount: tiers.length };
        }),
      );

      const outer = defineRead({
        key: "test.outer",
        input: z.object({ owner: z.string() }),
        run: ({ owner }) =>
          Effect.gen(function* () {
            const work = yield* WorkRead;
            const w = yield* work.get(WORK_A);
            const answer = yield* (yield* NestedRead).get(child, { owner });
            return { revision: w.revision, tiersCount: answer.tiersCount };
          }),
      });

      const host = makeTestReadHost({ definitions: [outer, countedChild] });
      const { answer, count } = yield* Effect.gen(function* () {
        const doorRef = yield* ReadDoor;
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
              yield* (yield* RevitRead).documents;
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

        expect(persistentResult.totalAttempts).toBe(3);
        expect(persistentResult.outcome._tag).toBe("Failure");
        if (persistentResult.outcome._tag === "Failure") {
          expect(persistentResult.outcome.failure).toBeInstanceOf(Refused);
          expect(persistentResult.outcome.failure.status).toBe(409);
          expect(persistentResult.outcome.failure.problem).toBe("read.refresh-needed");
          expect(persistentResult.outcome.failure.message).toBe(
            `${feedDep.work(workKey(WORK_A))} changed while reading 'test.persistent-drift' (tried 3 times).`,
          );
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

        const first = yield* withCaller(
          HUMAN_LOCAL,
          "req-live",
          door.value({ read: "test.historical", args: { target: DOC_A } }),
        );
        const point = yield* history.record(DOC_A, { kind: "captured" });

        const saved = yield* withCaller(
          HUMAN_LOCAL,
          "req-at",
          door.value({
            read: "test.historical",
            args: { target: DOC_A },
            selection: savedAt(point.id),
          }),
        );

        const absent = yield* Effect.result(
          withCaller(
            HUMAN_LOCAL,
            "req-missing",
            door.value({
              read: "test.historical",
              args: { target: DOC_A },
              selection: savedAt("00000000-0000-4000-8000-000000000000"),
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

            const first = yield* withCaller(
              HUMAN_LOCAL,
              "req-live-defaults",
              door.value({ read: "test.historical-defaults", args: { target: DOC_A } }),
            );
            const point = yield* history.record(DOC_A, { kind: "captured" });

            const omitted = yield* withCaller(
              HUMAN_LOCAL,
              "req-at-omitted",
              door.value({
                read: "test.historical-defaults",
                args: { target: DOC_A },
                selection: savedAt(point.id),
              }),
            );

            const reordered = yield* withCaller(
              HUMAN_LOCAL,
              "req-at-reordered",
              door.value({
                read: "test.historical-defaults",
                args: { limit: 10, target: DOC_A, mode: "fast" },
                selection: savedAt(point.id),
              }),
            );

            const different = yield* Effect.result(
              withCaller(
                HUMAN_LOCAL,
                "req-at-different",
                door.value({
                  read: "test.historical-defaults",
                  args: { target: DOC_A, mode: "full" },
                  selection: savedAt(point.id),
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
          initialWork: { marker: "alpha" },
        });
        const hostB = makeTestReadHost({
          definitions: [defB],
          initialWork: { marker: "beta" },
        });

        const scopeA = yield* Scope.make();
        const scopeB = yield* Scope.make();
        const ctxA = yield* Layer.buildWithScope(hostA.layer, scopeA);
        const ctxB = yield* Layer.buildWithScope(hostB.layer, scopeB);

        const clockA = Context.get(ctxA, FactClock);
        const doorA = Context.get(ctxA, ReadDoor);
        const clockB = Context.get(ctxB, FactClock);
        const doorB = Context.get(ctxB, ReadDoor);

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
        const fullLayer = openCoreLayer({ reads: [workReadDef], readDoorMaxRetries: 1 }).pipe(
          Layer.provideMerge(mem.layer),
        );

        yield* Effect.gen(function* () {
          const door = yield* ReadDoor;
          const workWrite = yield* WorkWrite;
          const ownerId = { requestId: "p049-write", caller: HUMAN_LOCAL, readOnly: false };
          const ownerWriter = yield* writer(ownerId);

          const readFiber = yield* Effect.forkChild(
            withCaller(HUMAN_LOCAL, "p049-read", door.value({ read: "test.p049.work", args: {} })),
          );
          yield* Deferred.await(paused);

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
        const fullLayer = openCoreLayer({ reads: [settingsReadDef] }).pipe(
          Layer.provideMerge(mem.layer),
        );

        yield* Effect.gen(function* () {
          const door = yield* ReadDoor;
          const clock = yield* FactClock;
          const db = yield* AuthorityDb;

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

          const held = yield* withCaller(
            HUMAN_LOCAL,
            "s1-read",
            door.value({ read: "test.s1.settings", args: {} }),
          );
          expect(held.seq).toBe(seededSeq);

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
    "P-082 (FL2/FL4/FL5): title, isActive, projectHome, document-changed and session-set changes each invalidate inventory; only projectHome and document-changed invalidate the document",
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
        const fence = { incarnationId: "inc-fl", openId: "1", keyEpoch: 0 };
        const frame = (
          seq: number,
          doc: {
            readonly title: string;
            readonly isActive: boolean;
            readonly changeRevision: number;
          },
          eventType: string = SSE_EVENT_TYPES.docOpened,
        ) =>
          makeSseEvent(
            seq + 1,
            eventType,
            makeTrackedDoc({
              key: DOC_A,
              openIncarnationId: fence.incarnationId,
              openSequence: 1,
              revisionSequence: doc.changeRevision,
              title: doc.title,
              isActive: doc.isActive,
              isFamily: false,
            }) as never,
          );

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
              if ((yield* clock.moved(sinceSeq, [dep])).length) return true;
              yield* Effect.yieldNow;
            }
            return (yield* clock.moved(sinceSeq, [dep])).length > 0;
          });

        const mem = createInMemoryTestLayer();
        const fullLayer = openCoreLayer({ reads: [inventoryReadDef] }).pipe(
          Layer.provideMerge(mem.layer),
        );

        yield* Effect.gen(function* () {
          const clock = yield* FactClock;
          const fleet = yield* RevitFleet;
          const door = yield* ReadDoor;

          const s1 = makeSession("session-fl-1");
          yield* mem.controls.revit.setRoster({ sessions: [s1], complete: true });
          for (let i = 0; i < 40; i++) {
            if ((yield* fleet.roster).sessions.length === 1) break;
            yield* Effect.yieldNow;
          }
          for (let i = 0; i < 8; i++) yield* Effect.yieldNow;

          const baseDoc = {
            title: "Hospital.rvt",
            isActive: true,
            changeRevision: 1,
          };
          yield* mem.controls.revit.pushEvent(s1.sessionId, frame(0, baseDoc));

          for (let i = 0; i < 80; i++) {
            const roster = yield* fleet.roster;
            if (roster.documents.length === 1 && (yield* clock.last) > 0) break;
            yield* Effect.yieldNow;
          }
          expect((yield* fleet.roster).documents).toHaveLength(1);

          const beforeDup = yield* clock.last;
          yield* mem.controls.revit.pushEvent(s1.sessionId, frame(1, baseDoc));
          for (let i = 0; i < 16; i++) yield* Effect.yieldNow;
          expect(yield* clock.moved(beforeDup, [feedDep.inventory])).toEqual([]);

          const beforeTitle = yield* clock.last;
          const afterTitleDoc = { ...baseDoc, title: "Hospital-Renamed.rvt" };
          yield* mem.controls.revit.pushEvent(s1.sessionId, frame(2, afterTitleDoc));
          expect(yield* waitUntilMoved(clock, beforeTitle, feedDep.inventory)).toBe(true);
          expect(yield* clock.moved(beforeTitle, [feedDep.document(DOC_A)])).toEqual([]);
          const ansTitle = yield* withCaller(
            HUMAN_LOCAL,
            "fl2-title",
            door.value({ read: "test.fl.inventory", args: {} }),
          );
          expect(ansTitle.value).toMatchObject({ titles: ["Hospital-Renamed.rvt"] });

          const beforeActive = yield* clock.last;
          const afterActiveDoc = { ...afterTitleDoc, isActive: false };
          yield* mem.controls.revit.pushEvent(s1.sessionId, frame(3, afterActiveDoc));
          expect(yield* waitUntilMoved(clock, beforeActive, feedDep.inventory)).toBe(true);
          expect(yield* clock.moved(beforeActive, [feedDep.document(DOC_A)])).toEqual([]);

          const beforeHome = yield* clock.last;
          const homeHold = yield* mem.controls.revit.holdOp("fl-home-bind");
          const homeFiber = yield* Effect.forkChild(
            fleet.dispatch({
              requestId: "fl-home-bind",
              intentSha: sha256Hex("fl-home-bind"),
              sessionId: s1.sessionId,
              key: "project.home.get",
              body: {},
              target: { key: DOC_A, fence },
              via: null,
            }),
          );
          yield* Deferred.await(homeHold.started);
          yield* homeHold.release({
            verdict: "committed",
            result: { state: "bound", path: "/projects/b", set: null, from: null, username: "u" },
          });
          yield* Fiber.join(homeFiber);
          expect(yield* waitUntilMoved(clock, beforeHome, feedDep.inventory)).toBe(true);
          expect(yield* clock.moved(beforeHome, [feedDep.document(DOC_A)])).toEqual([
            feedDep.document(DOC_A),
          ]);

          const beforeChange = yield* clock.last;
          const afterChangeDoc = { ...afterActiveDoc, changeRevision: 2 };
          yield* mem.controls.revit.pushEvent(
            s1.sessionId,
            frame(5, afterChangeDoc, SSE_EVENT_TYPES.docChanged),
          );
          expect(yield* waitUntilMoved(clock, beforeChange, feedDep.inventory)).toBe(true);
          expect(yield* waitUntilMoved(clock, beforeChange, feedDep.document(DOC_A))).toBe(true);
          const ansChange = yield* withCaller(
            HUMAN_LOCAL,
            "fl4-change",
            door.value({ read: "test.fl.inventory", args: {} }),
          );
          expect(ansChange.value).toMatchObject({ revisions: [2] });

          const beforeAddSession = yield* clock.last;
          const s2 = makeSession("session-fl-2");
          yield* mem.controls.revit.addSession(s2);
          expect(yield* waitUntilMoved(clock, beforeAddSession, feedDep.inventory)).toBe(true);

          const beforeIncomplete = yield* clock.last;
          yield* mem.controls.revit.setRoster({ sessions: [s1, s2], complete: false });
          expect(yield* waitUntilMoved(clock, beforeIncomplete, feedDep.inventory)).toBe(true);

          const beforeRemoveSession = yield* clock.last;
          yield* mem.controls.revit.setRoster({ sessions: [s1], complete: true });
          expect(yield* waitUntilMoved(clock, beforeRemoveSession, feedDep.inventory)).toBe(true);
        }).pipe(Effect.provide(fullLayer));
      }),
  );

  effectTest("attaches live document act fence to ranOn without adding inventory dep", () =>
    Effect.gen(function* () {
      const def = defineRead({
        key: "test.doc.live-fence",
        input: z.object({
          target: z.object({ kind: z.literal("document"), key: documentKeySchema }),
        }),
        run: ({ target }) => Effect.succeed({ ok: target.key }),
      });
      const mem = createInMemoryTestLayer();
      const fullLayer = openCoreLayer({ reads: [def] }).pipe(Layer.provideMerge(mem.layer));
      const fence = { incarnationId: "inc-live", openId: "3", keyEpoch: 0 };
      const s1 = {
        sessionId: "session-live-fence",
        process: {
          id: 1002,
          startUtcUnixMs: 1_700_000_000_000,
          instanceId: "inst-session-live-fence",
        },
        year: 2026,
        sdkSessionId: "sdk-session-live-fence",
        buildStamp: "test",
        selector: {
          lane: "dev" as const,
          serviceName: "test",
          sourceRoot: null,
          installedRoot: null,
        },
      };

      yield* Effect.gen(function* () {
        const door = yield* ReadDoor;
        const fleet = yield* RevitFleet;
        const clock = yield* FactClock;

        yield* mem.controls.revit.setRoster({ sessions: [s1], complete: true });
        for (let i = 0; i < 40; i++) {
          if ((yield* fleet.roster).sessions.length === 1) break;
          yield* Effect.yieldNow;
        }

        const beforeOpen = yield* withCaller(
          HUMAN_LOCAL,
          "live-fence-closed",
          door.value({
            read: "test.doc.live-fence",
            args: { target: { kind: "document", key: DOC_A } },
          }),
        );
        expect(beforeOpen.ranOn).toEqual({ kind: "live", capturing: false });
        expect(beforeOpen.deps).not.toContain(feedDep.inventory);

        const seqBefore = yield* clock.last;
        yield* mem.controls.revit.pushEvent(
          s1.sessionId,
          makeSseEvent(
            1,
            SSE_EVENT_TYPES.docOpened,
            makeTrackedDoc({
              key: DOC_A,
              openIncarnationId: fence.incarnationId,
              openSequence: 3,
              revisionSequence: 1,
              title: "Live.rvt",
              isActive: true,
              isFamily: false,
            }) as never,
          ),
        );
        for (let i = 0; i < 80; i++) {
          if ((yield* clock.moved(seqBefore, [feedDep.inventory])).length) break;
          yield* Effect.yieldNow;
        }

        const whileOpen = yield* withCaller(
          HUMAN_LOCAL,
          "live-fence-open",
          door.value({
            read: "test.doc.live-fence",
            args: { target: { kind: "document", key: DOC_A } },
          }),
        );
        expect(whileOpen.ranOn).toEqual({
          kind: "live",
          capturing: false,
          document: { key: DOC_A, fence },
        });
        expect(whileOpen.deps).not.toContain(feedDep.inventory);
      }).pipe(Effect.provide(fullLayer));
    }),
  );
});
