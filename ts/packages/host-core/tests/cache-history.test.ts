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
import { describe, expect } from "vite-plus/test";
import {
  HEAVY_READ_KINDS,
  bytesCacheCodec,
  cacheBlob,
  cacheKey,
  cacheKv,
  cacheReading,
  heavyReadCacheLayer,
  jsonCacheCodec,
} from "../src/cache/index.ts";
import {
  HISTORY_READ_ONLY_HEADER,
  assertNotHistoryReadOnly,
  checkpointHistoryLayer,
  checkpointHistoryLayerWith,
  historyKv,
  historySubject,
} from "../src/history/index.ts";
import {
  AuthorityDb,
  BlobStore,
  CacheDb,
  CheckpointHistory,
  HeavyReadCache,
  Refused,
  sha256Hex,
  type CacheCodec,
} from "../src/index.ts";
import { workRoutesLayer } from "../src/journal/index.ts";
import { effectTest } from "./effect-test.ts";
import { cacheDbSchema, createInMemoryTestLayer, peDbSchema } from "./in-memory-layer.ts";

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
  const servicesLayer = Layer.mergeAll(heavyReadCacheLayer, checkpointHistoryLayer).pipe(
    Layer.provide(workRoutesLayer),
  );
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
      cacheDb: Context.get(ctxA, CacheDb),
      blobs: Context.get(ctxA, BlobStore),
      history: Context.get(ctxA, CheckpointHistory),
      authority: Context.get(ctxA, AuthorityDb),
    },
    b: {
      ctx: ctxB,
      controls: b.controls,
      cache: Context.get(ctxB, HeavyReadCache),
      cacheDb: Context.get(ctxB, CacheDb),
      blobs: Context.get(ctxB, BlobStore),
      history: Context.get(ctxB, CheckpointHistory),
      authority: Context.get(ctxB, AuthorityDb),
    },
  };
});

describe("Gate 3: HeavyReadCache & CheckpointHistory two-instance suite", () => {
  effectTest("host-core and host-internal share single canonical Drizzle table objects", () =>
    Effect.sync(() => {
      expect(cacheReading).toBe(cacheDbSchema.reading);
      expect(cacheBlob).toBe(cacheDbSchema.blob);
      expect(cacheKv).toBe(cacheDbSchema.kv);
      expect(historyKv).toBe(peDbSchema.kv);
      expect(historySubject).toBe(peDbSchema.subject);
    }),
  );

  effectTest("a verified basis reuses the original observation and invalidates independently", () =>
    Effect.gen(function* () {
      const { a } = yield* bootTwoInstances;
      const kind = HEAVY_READ_KINDS.spaceScene;
      const key = cacheKey(kind, "doc:a", { basisDigest: sha256Hex("revision:42") });
      const next = cacheKey(kind, key.scope, "revision:43");
      const observation = {
        observedAt: "2026-12-13T00:00:00Z",
        documentRevision: 42,
        completeness: "complete" as const,
      };
      const codec = bytesCacheCodec;
      const answer = new Uint8Array([1, 2]);
      yield* a.cache.getOrCompute(key, codec, Effect.succeed(answer), observation);
      const same = yield* a.cache.getOrCompute(
        cacheKey(kind, key.scope, "revision:42"),
        codec,
        Effect.die("recomputed an unchanged basis"),
        { ...observation, observedAt: "2026-12-13T01:00:00Z" },
      );
      expect(same).toMatchObject({ value: answer, observation, reused: true });
      const rows = yield* a.cacheDb.read((db) => db.select().from(cacheReading).all());
      expect(rows).toHaveLength(1);
      expect(rows[0]!.filterKey).toBe(key.digest);
      expect(JSON.parse(rows[0]!.metadataJson)).toMatchObject(observation);
      yield* a.cache.put(next, codec, answer, { ...observation, documentRevision: 43 });
      expect(yield* a.cache.invalidateScope(key.scope, kind, key.digest)).toBe(1);
      expect(Option.isNone(yield* a.cache.get(key, codec))).toBe(true);
      expect(Option.getOrThrow(yield* a.cache.latest(kind, key.scope, codec))).toMatchObject({
        digest: next.digest,
        observation: { documentRevision: 43 },
      });
      expect(yield* a.cache.invalidateScope(key.scope)).toBe(1);
    }),
  );

  effectTest("invalidating a running compute prevents a late result replacing a newer hit", () =>
    Effect.gen(function* () {
      const { a } = yield* bootTwoInstances;
      const key = cacheKey(HEAVY_READ_KINDS.loadedFamilies, "doc:a", "basis");
      const codec = jsonCacheCodec<number>();
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const old = yield* Effect.forkChild(
        a.cache.getOrCompute(
          key,
          codec,
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
            return 1;
          }),
        ),
      );
      yield* Deferred.await(started);
      yield* a.cache.invalidateScope(key.scope, key.kind);
      expect((yield* a.cache.getOrCompute(key, codec, Effect.succeed(2))).value).toBe(2);
      yield* Deferred.succeed(release, undefined);
      expect((yield* Fiber.join(old)).value).toBe(1);
      expect(Option.getOrThrow(yield* a.cache.get(key, codec)).value).toBe(2);
    }),
  );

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

  effectTest(
    "HeavyReadCache hands off flight to joiner when leader is interrupted, while Refused propagates without storing",
    () =>
      Effect.gen(function* () {
        const { a } = yield* bootTwoInstances;
        const codec = jsonCacheCodec<{ readonly n: number }>();
        const key = cacheKey(HEAVY_READ_KINDS.ductsRetained, "doc:interrupt", "rev:1");

        const started = yield* Deferred.make<void>();
        const neverFinishes = Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
        );

        const leader = yield* Effect.forkChild(a.cache.getOrCompute(key, codec, neverFinishes));
        yield* Deferred.await(started);
        const joiner = yield* Effect.forkChild(
          a.cache.getOrCompute(key, codec, Effect.succeed({ n: 99 })),
        );
        yield* Effect.yieldNow;

        // Interrupting the leader hands off: the joiner becomes the new leader and succeeds!
        yield* Fiber.interrupt(leader);
        const joinerResult = yield* Fiber.join(joiner);
        expect(joinerResult.value).toEqual({ n: 99 });
        expect(joinerResult.reused).toBe(false);

        const stored = yield* a.cache.get(key, codec);
        expect(Option.isSome(stored)).toBe(true);
        if (Option.isSome(stored)) {
          expect(stored.value.value).toEqual({ n: 99 });
        }

        // Ordinary domain Refused propagates to waiting joiners and stores nothing.
        const failKey = cacheKey(HEAVY_READ_KINDS.ductsRetained, "doc:refused-flight", "rev:1");
        const failStarted = yield* Deferred.make<void>();
        const failRelease = yield* Deferred.make<void>();
        const failingCompute = Effect.gen(function* () {
          yield* Deferred.succeed(failStarted, undefined);
          yield* Deferred.await(failRelease);
          return yield* new Refused({
            problem: "revit.busy",
            message: "Revit busy",
            status: 503,
          });
        });

        const failLeader = yield* Effect.forkChild(
          a.cache.getOrCompute(failKey, codec, failingCompute),
        );
        yield* Deferred.await(failStarted);
        const failJoiner = yield* Effect.forkChild(
          a.cache.getOrCompute(failKey, codec, Effect.succeed({ n: 777 })),
        );
        yield* Effect.yieldNow;

        yield* Deferred.succeed(failRelease, undefined);
        const [leaderExit, joinerFailExit] = yield* Effect.all([
          Fiber.await(failLeader),
          Fiber.await(failJoiner),
        ]);
        expect(Exit.isFailure(leaderExit)).toBe(true);
        expect(Exit.isFailure(joinerFailExit)).toBe(true);
        if (Exit.isFailure(joinerFailExit)) {
          const err = Option.getOrUndefined(Cause.findErrorOption(joinerFailExit.cause));
          expect(err).toBeInstanceOf(Refused);
          expect(err?.problem).toBe("revit.busy");
        }
        expect(Option.isNone(yield* a.cache.get(failKey, codec))).toBe(true);
      }),
  );

  effectTest(
    "HeavyReadCache namespaces kinds under hrc:, ignoring legacy schedule rows and preserving legacy reading_element rows on invalidateScope",
    () =>
      Effect.gen(function* () {
        const { a } = yield* bootTwoInstances;
        const codec = jsonCacheCodec<{ readonly source: string }>();
        const scope = "doc:legacy-coexist";

        // Seed a pre-existing legacy `"schedule"` row + child `reading_element` row in CacheDb.
        const legacyPayload = new TextEncoder().encode(JSON.stringify({ source: "legacy" }));
        const legacyBlob = yield* a.blobs.put(legacyPayload, false);
        yield* a.cacheDb.tx("seed-legacy-schedule", (tx) => {
          tx.insert(cacheDbSchema.reading)
            .values({
              id: "legacy-schedule-row-1",
              kind: "schedule",
              scopeKey: scope,
              documentKey: scope,
              filterKey: sha256Hex("legacy-filter"),
              blobSha: legacyBlob.sha256,
              state: "ready",
              pointerSlot: null,
              capturedAt: "9999999999999999:999999999999",
              completedAt: "9999999999999999:999999999999",
              metadataJson: "{}",
            })
            .returning({ id: cacheDbSchema.reading.id })
            .all();
          tx.insert(cacheDbSchema.readingElement)
            .values({
              readingId: "legacy-schedule-row-1",
              uniqueId: "uid-legacy-el-1",
              elementId: 1001,
              paramHash: "hash-1",
            })
            .returning({ uniqueId: cacheDbSchema.readingElement.uniqueId })
            .all();
        });

        // HeavyReadCache.latest("schedule", ...) ignores the legacy non-`hrc:` row.
        expect(Option.isNone(yield* a.cache.latest(HEAVY_READ_KINDS.schedule, scope, codec))).toBe(
          true,
        );

        // Storing a HeavyReadCache `"schedule"` entry does not collide with the legacy row.
        const hrcKey = cacheKey(HEAVY_READ_KINDS.schedule, scope, "rev:1");
        yield* a.cache.put(hrcKey, codec, { source: "hrc" });
        const latestHrc = yield* a.cache.latest(HEAVY_READ_KINDS.schedule, scope, codec);
        expect(Option.isSome(latestHrc)).toBe(true);
        if (Option.isSome(latestHrc)) {
          expect(latestHrc.value.value).toEqual({ source: "hrc" });
        }

        // `invalidateScope(scope)` without `kind` removes ONLY `hrc:%` rows, leaving legacy rows
        // and their `reading_element` children intact.
        const removed = yield* a.cache.invalidateScope(scope);
        expect(removed).toBe(1);
        expect(Option.isNone(yield* a.cache.get(hrcKey, codec))).toBe(true);

        const remaining = yield* a.cacheDb.read((db) => ({
          readings: db
            .select({ id: cacheDbSchema.reading.id, kind: cacheDbSchema.reading.kind })
            .from(cacheDbSchema.reading)
            .where(eq(cacheDbSchema.reading.scopeKey, scope))
            .all(),
          elements: db
            .select({ uniqueId: cacheDbSchema.readingElement.uniqueId })
            .from(cacheDbSchema.readingElement)
            .where(eq(cacheDbSchema.readingElement.readingId, "legacy-schedule-row-1"))
            .all(),
        }));
        expect(remaining.readings).toEqual([{ id: "legacy-schedule-row-1", kind: "schedule" }]);
        expect(remaining.elements).toEqual([{ uniqueId: "uid-legacy-el-1" }]);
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
                schemaVersion: 1,
                sink: "work",
                docJson: JSON.stringify({ rooms: [{ id: "r1", cfm: 400 }] }),
                updatedMs: 1000,
              },
              {
                kind: "fans",
                scopeKey: workKey(fansWorkKey),
                revision: 2,
                schemaVersion: 1,
                sink: "work",
                docJson: JSON.stringify({ fans: ["EF-1"] }),
                updatedMs: 1000,
              },
              {
                kind: "rooms",
                scopeKey: workKey(otherDocWorkKey),
                revision: 1,
                schemaVersion: 1,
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

  effectTest(
    "CheckpointHistory worker survives a defect during keep() and still seals subsequent keep() + record()",
    () =>
      Effect.gen(function* () {
        const base = createInMemoryTestLayer({ serviceName: "defect-resilience" });
        const baseCtx = yield* Layer.build(base.layer);
        const realBlobs = Context.get(baseCtx, BlobStore);

        let defectNextPut = true;
        const flakyBlobsLayer = Layer.succeed(
          BlobStore,
          BlobStore.of({
            put: (bytes, durable) =>
              Effect.suspend(() => {
                if (defectNextPut) {
                  defectNextPut = false;
                  return Effect.die(new Error("simulated unexpected BlobStore defect"));
                }
                return realBlobs.put(bytes, durable);
              }),
            get: (sha) => realBlobs.get(sha),
            stat: (sha) => realBlobs.stat(sha),
            stream: (sha) => realBlobs.stream(sha),
          }),
        );

        const historyLayer = checkpointHistoryLayer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(AuthorityDb, Context.get(baseCtx, AuthorityDb)),
              flakyBlobsLayer,
              workRoutesLayer,
            ),
          ),
        );
        const ctx = yield* Layer.build(historyLayer);
        const history = Context.get(ctx, CheckpointHistory);
        const doc = docKey("worker-defect");

        // First keep triggers a defect inside BlobStore.put; worker MUST stay alive.
        yield* history.keep(doc, {
          read: "defect.first",
          argsKey: "{}",
          answer: makeAnswer({ step: 1 }, 1, "eval-1"),
        });
        // Second keep + record must succeed cleanly without hanging.
        yield* history.keep(doc, {
          read: "defect.second",
          argsKey: "{}",
          answer: makeAnswer({ step: 2 }, 2, "eval-2"),
        });
        const point = yield* history.record(doc, { kind: "captured" });
        expect(point.seq).toBe(1);

        const snap = yield* history.at(point.id);
        expect(Option.isSome(snap)).toBe(true);
        if (Option.isSome(snap)) {
          expect(snap.value.publications.map((p) => p.read)).toEqual(["defect.second"]);
          expect(snap.value.publications[0]?.answer.value).toEqual({ step: 2 });
        }
      }),
  );

  effectTest(
    "CheckpointHistory enforces configurable maxPointsPerDocument pruning and atomic maxBytes refusal",
    () =>
      Effect.gen(function* () {
        // 1. Per-document retention cap prunes oldest points atomically while keeping newest intact.
        const pruneBase = createInMemoryTestLayer({ serviceName: "prune-cap" });
        const pruneLayer = checkpointHistoryLayerWith({ maxPointsPerDocument: 3 }).pipe(
          Layer.provide(workRoutesLayer),
          Layer.provideMerge(pruneBase.layer),
        );
        const pruneCtx = yield* Layer.build(pruneLayer);
        const pruneHistory = Context.get(pruneCtx, CheckpointHistory);
        const doc = docKey("retention-cap");

        const recordedIds: string[] = [];
        for (let i = 1; i <= 5; i++) {
          yield* pruneHistory.keep(doc, {
            read: "retention.probe",
            argsKey: "{}",
            answer: makeAnswer({ n: i }, i, `eval-${i}`),
          });
          const pt = yield* pruneHistory.record(doc, { kind: "captured" });
          recordedIds.push(pt.id);
        }

        const listed = yield* pruneHistory.list(doc);
        expect(listed.map((p) => p.seq)).toEqual([5, 4, 3]);
        expect(Option.isNone(yield* pruneHistory.at(recordedIds[0]!))).toBe(true);
        expect(Option.isNone(yield* pruneHistory.at(recordedIds[1]!))).toBe(true);
        for (const keptId of recordedIds.slice(2)) {
          expect(Option.isSome(yield* pruneHistory.at(keptId))).toBe(true);
        }

        // 2. Hard maxBytes cap refuses atomically with 507 history.storage-full and leaves zero partial rows.
        const byteBase = createInMemoryTestLayer({ serviceName: "byte-cap" });
        const byteLayer = checkpointHistoryLayerWith({
          maxBytes: 4_000,
          maxPointsPerDocument: 100,
        }).pipe(Layer.provide(workRoutesLayer), Layer.provideMerge(byteBase.layer));
        const byteCtx = yield* Layer.build(byteLayer);
        const byteHistory = Context.get(byteCtx, CheckpointHistory);
        const byteAuthority = Context.get(byteCtx, AuthorityDb);
        const capDoc = docKey("byte-cap");

        let keptCount = 0;
        let refusedCount = 0;
        for (let i = 0; i < 6; i++) {
          yield* byteHistory.keep(capDoc, {
            read: "byte.probe",
            argsKey: "{}",
            answer: makeAnswer({ i, pad: String(i).repeat(1200) }, i + 1, `cap-${i}`),
          });
          const exit = yield* Effect.exit(byteHistory.record(capDoc, { kind: "captured" }));
          if (Exit.isSuccess(exit)) {
            keptCount++;
          } else {
            refusedCount++;
            const err = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
            expect(err).toBeInstanceOf(Refused);
            expect(err?.status).toBe(507);
            expect(err?.problem).toBe("history.storage-full");
          }
        }
        expect(keptCount).toBeGreaterThan(0);
        expect(keptCount).toBeLessThan(6);
        expect(refusedCount).toBe(6 - keptCount);

        const capPoints = yield* byteHistory.list(capDoc);
        expect(capPoints).toHaveLength(keptCount);
        for (const pt of capPoints) {
          expect(Option.isSome(yield* byteHistory.at(pt.id))).toBe(true);
        }

        const kvCounts = yield* byteAuthority.read((db) => ({
          points: db
            .select({ key: peDbSchema.kv.key })
            .from(peDbSchema.kv)
            .where(eq(peDbSchema.kv.ns, "history_point"))
            .all().length,
          pubs: db
            .select({ key: peDbSchema.kv.key })
            .from(peDbSchema.kv)
            .where(eq(peDbSchema.kv.ns, "history_publication"))
            .all().length,
        }));
        expect(kvCounts.points).toBe(keptCount);
        expect(kvCounts.pubs).toBe(keptCount);
      }),
  );
});
