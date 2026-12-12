import {
  bindWork,
  documentKeySchema,
  workKey,
  type DocumentKey,
  type StatelessRead,
} from "@pe/host-contracts/agent";
import { eq } from "drizzle-orm";
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, describe, expect } from "vite-plus/test";
import {
  HEAVY_READ_KINDS,
  bytesCacheCodec,
  cacheKey,
  heavyReadCacheLayer,
  jsonCacheCodec,
} from "../src/cache/index.ts";
import {
  HISTORY_READ_ONLY_HEADER,
  assertNotHistoryReadOnly,
  checkpointHistoryLayer,
} from "../src/history/index.ts";
import {
  AuthorityDb,
  CheckpointHistory,
  HeavyReadCache,
  Refused,
  sha256Hex,
  type CacheCodec,
} from "../src/index.ts";
import { effectTest } from "./effect-test.ts";
import { createInMemoryTestLayer, peDbSchema } from "./in-memory-layer.ts";

const docKey = (name: string): DocumentKey => documentKeySchema.parse(`doc:${name}`);

const makeAnswer = (value: unknown, seq: number, evaluation: string): StatelessRead => ({
  value,
  seq,
  deps: [],
  ranOn: { kind: "fixture", name: "gate3" },
  evaluation,
});

const bootTwoInstances = Effect.gen(function* () {
  const a = createInMemoryTestLayer({ serviceName: "host-a" });
  const b = createInMemoryTestLayer({ serviceName: "host-b" });
  const servicesLayer = Layer.mergeAll(heavyReadCacheLayer, checkpointHistoryLayer);
  const fullA = servicesLayer.pipe(Layer.provideMerge(a.layer));
  const fullB = servicesLayer.pipe(Layer.provideMerge(b.layer));
  const [ctxA, ctxB] = yield* Effect.all([Layer.build(fullA), Layer.build(fullB)], {
    concurrency: "unbounded",
  });
  return {
    a: {
      ctx: ctxA,
      controls: a.controls,
      cache: Context.get(ctxA, HeavyReadCache),
      history: Context.get(ctxA, CheckpointHistory),
      authority: Context.get(ctxA, AuthorityDb),
    },
    b: {
      ctx: ctxB,
      controls: b.controls,
      cache: Context.get(ctxB, HeavyReadCache),
      history: Context.get(ctxB, CheckpointHistory),
      authority: Context.get(ctxB, AuthorityDb),
    },
  };
});

describe("Gate 3: HeavyReadCache & CheckpointHistory two-instance suite", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(url)) {
        throw new Error(`Gate 3 forbids loopback self-HTTP: ${url}`);
      }
      return originalFetch(input, init);
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  effectTest(
    "HeavyReadCache.getOrCompute deduplicates concurrent flights and failed computes store nothing",
    () =>
      Effect.gen(function* () {
        const { a } = yield* bootTwoInstances;
        const codec = jsonCacheCodec<{ readonly families: readonly string[] }>();
        const key = cacheKey(HEAVY_READ_KINDS.loadedFamilies, "doc:a", "rev:1");

        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let computeCalls = 0;

        const compute = Effect.gen(function* () {
          computeCalls++;
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
          return { families: ["AHU-1", "VAV-2"] };
        });

        // Start two concurrent callers on the same (kind, scope, digest) key.
        const fiber1 = yield* Effect.forkChild(a.cache.getOrCompute(key, codec, compute));
        yield* Deferred.await(started);
        const fiber2 = yield* Effect.forkChild(a.cache.getOrCompute(key, codec, compute));
        yield* Effect.yieldNow;
        expect(computeCalls).toBe(1);

        yield* Deferred.succeed(release, undefined);
        const [res1, res2] = yield* Effect.all([Fiber.join(fiber1), Fiber.join(fiber2)]);
        expect(computeCalls).toBe(1);
        expect(res1.value).toEqual({ families: ["AHU-1", "VAV-2"] });
        expect(res2.value).toEqual({ families: ["AHU-1", "VAV-2"] });
        expect(res1.blob).toEqual(res2.blob);
        expect(res1.reused).toBe(false);
        expect(res2.reused).toBe(true);

        // Subsequent call hits cache without running compute again.
        const res3 = yield* a.cache.getOrCompute(key, codec, compute);
        expect(computeCalls).toBe(1);
        expect(res3.reused).toBe(true);

        // Failed compute stores nothing; next caller retries and succeeds.
        const failKey = cacheKey(HEAVY_READ_KINDS.schedule, "doc:a", "rev:fail");
        let attempts = 0;
        const failedExit = yield* Effect.exit(
          a.cache.getOrCompute(
            failKey,
            codec,
            Effect.suspend(() => {
              attempts++;
              return Effect.fail(
                new Refused({ problem: "revit.busy", message: "Revit busy", status: 503 }),
              );
            }),
          ),
        );
        expect(Exit.isFailure(failedExit)).toBe(true);
        expect(attempts).toBe(1);
        expect(Option.isNone(yield* a.cache.get(failKey, codec))).toBe(true);

        const recovered = yield* a.cache.getOrCompute(
          failKey,
          codec,
          Effect.sync(() => {
            attempts++;
            return { families: ["Recovered"] };
          }),
        );
        expect(attempts).toBe(2);
        expect(recovered.reused).toBe(false);
        expect(recovered.value).toEqual({ families: ["Recovered"] });
      }),
  );

  effectTest("HeavyReadCache settles waiting joiners if leader fails or is interrupted", () =>
    Effect.gen(function* () {
      const { a } = yield* bootTwoInstances;
      const codec = jsonCacheCodec<{ readonly n: number }>();
      const key = cacheKey(HEAVY_READ_KINDS.ductsRetained, "doc:interrupt", "rev:1");

      const started = yield* Deferred.make<void>();
      const neverFinishes = Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));

      const leader = yield* Effect.forkChild(a.cache.getOrCompute(key, codec, neverFinishes));
      yield* Deferred.await(started);
      const joiner = yield* Effect.forkChild(
        a.cache.getOrCompute(key, codec, Effect.succeed({ n: 99 })),
      );
      yield* Effect.yieldNow;

      yield* Fiber.interrupt(leader);
      const joinerExit = yield* Fiber.await(joiner);
      expect(Exit.isFailure(joinerExit)).toBe(true);
      expect(Option.isNone(yield* a.cache.get(key, codec))).toBe(true);

      // Key is no longer stuck in flights; a fresh call succeeds cleanly.
      const after = yield* a.cache.getOrCompute(key, codec, Effect.succeed({ n: 42 }));
      expect(after.value).toEqual({ n: 42 });
    }),
  );

  effectTest(
    "HeavyReadCache treats decode throws and corrupt blobs as misses, supports binary & latest, and invalidates scopes",
    () =>
      Effect.gen(function* () {
        const { a, b } = yield* bootTwoInstances;
        const jsonCodec = jsonCacheCodec<{ readonly version: number }>();
        const scopeA = "doc:model-a";
        const scopeB = "doc:model-b";

        // Put v1 then v2 at the same TestClock instant (monotonic sequence tie-breaker).
        const k1 = cacheKey(HEAVY_READ_KINDS.takeoff, scopeA, "digest-1");
        const k2 = cacheKey(HEAVY_READ_KINDS.takeoff, scopeA, "digest-2");
        const put1 = yield* a.cache.put(k1, jsonCodec, { version: 1 });
        yield* TestClock.adjust("10 millis");
        const put2 = yield* a.cache.put(k2, jsonCodec, { version: 2 });
        expect(put1.reused).toBe(false);
        expect(put2.reused).toBe(false);

        // `latest` returns newest entry regardless of digest ("show last capture, marked stale").
        const latestOpt = yield* a.cache.latest(HEAVY_READ_KINDS.takeoff, scopeA, jsonCodec);
        expect(Option.isSome(latestOpt)).toBe(true);
        if (Option.isSome(latestOpt)) {
          expect(latestOpt.value.value).toEqual({ version: 2 });
          expect(latestOpt.value.digest).toBe(k2.digest);
          expect(latestOpt.value.reused).toBe(true);
        }

        // Throwing codec.decode is treated as a cache miss (Option.none), never fatal.
        const throwingCodec: CacheCodec<{ readonly version: number }> = {
          encode: jsonCodec.encode,
          decode: () => {
            throw new Error("schema drift");
          },
        };
        expect(Option.isNone(yield* a.cache.get(k2, throwingCodec))).toBe(true);
        expect(
          Option.isNone(yield* a.cache.latest(HEAVY_READ_KINDS.takeoff, scopeA, throwingCodec)),
        ).toBe(true);

        // Corrupt underlying CAS blob -> treated as a cache miss (Option.none), never fatal.
        a.controls.blobs.corrupt(put2.blob.sha256, new TextEncoder().encode("corrupted-bytes"));
        expect(Option.isNone(yield* a.cache.get(k2, jsonCodec))).toBe(true);
        expect(
          Option.isNone(yield* a.cache.latest(HEAVY_READ_KINDS.takeoff, scopeA, jsonCodec)),
        ).toBe(true);
        // Intact entry k1 is unaffected.
        const hit1 = yield* a.cache.get(k1, jsonCodec);
        expect(Option.isSome(hit1)).toBe(true);

        // Binary payload (3D Space PSC1 .bin) roundtrip.
        const pscBytes = new Uint8Array([0x50, 0x53, 0x43, 0x31, 0x00, 0x01, 0xff, 0x42]);
        const binKey = cacheKey(HEAVY_READ_KINDS.spaceScene, scopeA, "scene-rev-7");
        const binPut = yield* a.cache.put(binKey, bytesCacheCodec, pscBytes);
        expect(binPut.blob.sha256).toBe(sha256Hex(pscBytes));
        const binHit = yield* a.cache.get(binKey, bytesCacheCodec);
        expect(Option.isSome(binHit)).toBe(true);
        if (Option.isSome(binHit)) {
          expect([...binHit.value.value]).toEqual([...pscBytes]);
        }

        // Scope invalidation (kind-filtered, then full scope) + untouched scope & Host B isolation.
        const otherScopeKey = cacheKey(HEAVY_READ_KINDS.takeoff, scopeB, "other-1");
        yield* a.cache.put(otherScopeKey, jsonCodec, { version: 99 });
        yield* b.cache.put(k1, jsonCodec, { version: 777 });

        const removedTakeoffs = yield* a.cache.invalidateScope(scopeA, HEAVY_READ_KINDS.takeoff);
        expect(removedTakeoffs).toBe(2);
        expect(Option.isNone(yield* a.cache.get(k1, jsonCodec))).toBe(true);
        expect(Option.isSome(yield* a.cache.get(binKey, bytesCacheCodec))).toBe(true);

        const removedRemaining = yield* a.cache.invalidateScope(scopeA);
        expect(removedRemaining).toBe(1);
        expect(Option.isNone(yield* a.cache.get(binKey, bytesCacheCodec))).toBe(true);

        // Scope B in Host A and Host B's own cache are untouched.
        expect(Option.isSome(yield* a.cache.get(otherScopeKey, jsonCodec))).toBe(true);
        const hostBHit = yield* b.cache.get(k1, jsonCodec);
        expect(Option.isSome(hostBHit)).toBe(true);
        if (Option.isSome(hostBHit)) {
          expect(hostBHit.value.value).toEqual({ version: 777 });
        }
      }),
  );

  effectTest(
    "CheckpointHistory keeps off-path, seals publications + Work, reads stored-only at(), and isolates two instances",
    () =>
      Effect.gen(function* () {
        const { a, b } = yield* bootTwoInstances;
        const docA = docKey("project-alpha");
        const docOther = docKey("project-beta");
        const roomsWorkKey = bindWork("rooms", docA);
        const fansWorkKey = bindWork("fans", docA);
        const otherDocWorkKey = bindWork("rooms", docOther);

        // Seed Work rows in Host A AuthorityDb.
        yield* a.authority.tx("seed-work", (tx) => {
          tx.insert(peDbSchema.subject)
            .values([
              {
                kind: "rooms",
                scopeKey: workKey(roomsWorkKey),
                revision: 1,
                history: 0,
                sink: "work",
                docJson: JSON.stringify({ rooms: [{ id: "r1", cfm: 400 }] }),
                updatedMs: 1000,
              },
              {
                kind: "fans",
                scopeKey: workKey(fansWorkKey),
                revision: 2,
                history: 0,
                sink: "work",
                docJson: JSON.stringify({ fans: ["EF-1"] }),
                updatedMs: 1000,
              },
              {
                kind: "rooms",
                scopeKey: workKey(otherDocWorkKey),
                revision: 1,
                history: 0,
                sink: "work",
                docJson: JSON.stringify({ rooms: [{ id: "other" }] }),
                updatedMs: 1000,
              },
            ])
            .returning({ id: peDbSchema.subject.id })
            .all();
        });

        // Off-path keep: returns immediately; second keep on same (read, argsKey) supersedes first.
        yield* a.history.keep(docA, {
          read: "families.loaded",
          argsKey: '{"scope":"all"}',
          answer: makeAnswer({ count: 10 }, 1, "eval-1"),
        });
        yield* a.history.keep(docA, {
          read: "families.loaded",
          argsKey: '{"scope":"all"}',
          answer: makeAnswer({ count: 12 }, 2, "eval-2"),
        });
        yield* a.history.keep(docA, {
          read: "schedules.grid",
          argsKey: '{"id":"s1"}',
          answer: makeAnswer({ rows: 5 }, 3, "eval-3"),
        });

        yield* TestClock.adjust("500 millis");
        const p1 = yield* a.history.record(docA, { kind: "captured" });
        expect(p1.document).toBe(docA);
        expect(p1.seq).toBe(1);
        expect(p1.atMs).toBe(500);
        expect(p1.reason).toEqual({ kind: "captured" });

        // Mutate live Work in AuthorityDb AFTER recording p1 — `at(p1.id)` must still return p1's snapshot!
        yield* a.authority.tx("mutate-work-after-p1", (tx) => {
          tx.update(peDbSchema.subject)
            .set({
              revision: 2,
              docJson: JSON.stringify({ rooms: [{ id: "r1", cfm: 999 }] }),
              updatedMs: 2000,
            })
            .where(eq(peDbSchema.subject.scopeKey, workKey(roomsWorkKey)))
            .returning({ id: peDbSchema.subject.id })
            .all();
        });

        yield* TestClock.adjust("1000 millis");
        const p2 = yield* a.history.record(docA, { kind: "write", receipt: "rcpt-42" });
        expect(p2.seq).toBe(2);
        expect(p2.atMs).toBe(1500);

        // `list` returns ordered points (newest first) scoped to docA only.
        const listedA = yield* a.history.list(docA);
        expect(listedA.map((p) => p.id)).toEqual([p2.id, p1.id]);
        expect(yield* a.history.list(docOther)).toEqual([]);

        // Host B sees zero points from Host A (two-instance isolation).
        expect(yield* b.history.list(docA)).toEqual([]);
        expect(Option.isNone(yield* b.history.at(p1.id))).toBe(true);

        // `at(p1.id)` serves stored publications & historical Work (zero re-reads from Revit/homes/live Work).
        const snap1 = yield* a.history.at(p1.id);
        expect(Option.isSome(snap1)).toBe(true);
        if (Option.isSome(snap1)) {
          expect(snap1.value.point).toEqual(p1);
          expect(snap1.value.publications).toHaveLength(2);
          const famPub = snap1.value.publications.find((p) => p.read === "families.loaded");
          expect(famPub?.answer.value).toEqual({ count: 12 });
          expect(famPub?.answer.evaluation).toBe("eval-2");
          expect(snap1.value.work).toHaveLength(2);
          const roomsWork = snap1.value.work.find((w) => w.key.route === "rooms");
          expect(roomsWork?.doc).toEqual({ rooms: [{ id: "r1", cfm: 400 }] });
        }

        // `at(p2.id)` reflects the post-write Work (cfm: 999).
        const snap2 = yield* a.history.at(p2.id);
        expect(Option.isSome(snap2)).toBe(true);
        if (Option.isSome(snap2)) {
          const roomsWork = snap2.value.work.find((w) => w.key.route === "rooms");
          expect(roomsWork?.doc).toEqual({ rooms: [{ id: "r1", cfm: 999 }] });
        }

        // Corrupting a stored publication blob makes `at(p1.id)` return Option.none() instead of serving corrupt bytes.
        const pubAnswerBytes = new TextEncoder().encode(
          JSON.stringify(makeAnswer({ count: 12 }, 2, "eval-2")),
        );
        a.controls.blobs.corrupt(
          sha256Hex(pubAnswerBytes),
          new TextEncoder().encode("tampered-json"),
        );
        expect(Option.isNone(yield* a.history.at(p1.id))).toBe(true);

        // Fencing AuthorityDb refuses new `record()` calls cleanly with Refused(409, "history.unavailable").
        yield* a.controls.authority.setFence({ open: false, reason: "discarded" });
        const fencedExit = yield* Effect.exit(
          a.history.record(docA, { kind: "restore", from: p1.id }),
        );
        expect(Exit.isFailure(fencedExit)).toBe(true);
        if (Exit.isFailure(fencedExit)) {
          const err = Option.getOrUndefined(Cause.findErrorOption(fencedExit.cause));
          expect(err).toBeInstanceOf(Refused);
          expect(err?.status).toBe(409);
          expect(err?.problem).toBe("history.unavailable");
        }

        // Write fence helper rejects x-pe-history-point with 409 history.read-only.
        const fenceExit = yield* Effect.exit(
          assertNotHistoryReadOnly(new Headers({ [HISTORY_READ_ONLY_HEADER]: p1.id })),
        );
        expect(Exit.isFailure(fenceExit)).toBe(true);
        if (Exit.isFailure(fenceExit)) {
          const err = Option.getOrUndefined(Cause.findErrorOption(fenceExit.cause));
          expect(err).toBeInstanceOf(Refused);
          expect(err?.status).toBe(409);
          expect(err?.problem).toBe("history.read-only");
        }
        yield* assertNotHistoryReadOnly(new Headers());
      }),
  );
});
