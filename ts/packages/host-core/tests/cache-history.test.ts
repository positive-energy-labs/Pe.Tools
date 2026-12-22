import {
  bindWork,
  documentKeySchema,
  workKey,
  type DocumentKey,
  type StatelessRead,
} from "@pe/host-contracts/agent";
import { and, eq } from "drizzle-orm";
import { Cause, Context, Effect, Exit, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect } from "vite-plus/test";
import {
  HEAVY_READ_KINDS,
  HeavyReadCacheLimits,
  SPACE_SCENE_CACHE_LIMITS,
  bytesCacheCodec,
  cacheBlob,
  cacheKey,
  cacheKv,
  cacheReading,
  heavyReadCacheLayer,
  jsonCacheCodec,
  type HeavyReadCacheLimitsConfig,
} from "../src/cache/index.ts";
import {
  checkpointHistoryLayer,
  checkpointHistoryLayerWith,
  historyKv,
  historySubject,
  type CheckpointHistoryLimitsConfig,
} from "../src/history/index.ts";
import {
  AuthorityDb,
  BlobStore,
  CacheBlobStore,
  CacheDb,
  CheckpointHistory,
  HeavyReadCache,
  Refused,
  SPACE_OBSERVATION_SCHEMA,
  SpaceObservations,
  sha256Hex,
  spaceObservationsLayer,
  type CacheCodec,
  type CacheKey,
  FactClock,
} from "../src/index.ts";
import { padSeq } from "../src/history/answer-timeline.ts";
import { workRoutesLayer } from "../src/journal/index.ts";
import { HISTORY_POINT_HEADER, NO_INPUTS, requireLive } from "../src/selection/index.ts";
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
  const servicesLayer = Layer.mergeAll(
    heavyReadCacheLayer,
    checkpointHistoryLayer.pipe(Layer.provideMerge(spaceObservationsLayer)),
  ).pipe(Layer.provide(Layer.mergeAll(workRoutesLayer, FactClock.layer())));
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
        a.controls.cacheBlobs.corrupt(
          put2.blob.sha256,
          new TextEncoder().encode("corrupted-bytes"),
        );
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
    "a reused reading is a new observation: the prior stays retrievable by id and latest names the reuse",
    () =>
      Effect.gen(function* () {
        const { a } = yield* bootTwoInstances;
        type Reading = { readonly id: string; readonly capturedAt: string; readonly from?: string };
        const codec = jsonCacheCodec<Reading>();
        const scope = "work:families:doc:reuse";
        const kind = HEAVY_READ_KINDS.loadedFamilies;
        const prior: Reading = { id: sha256Hex("prior"), capturedAt: "2026-12-16T00:00:00.000Z" };
        yield* a.cache.put(cacheKey(kind, scope, prior.id), codec, prior, prior);
        yield* TestClock.adjust("10 millis");
        const reused: Reading = {
          id: sha256Hex("reused"),
          capturedAt: "2026-12-16T00:00:01.000Z",
          from: prior.id,
        };
        yield* a.cache.put(cacheKey(kind, scope, reused.id), codec, reused, reused);

        const byId = yield* a.cache.byId(kind, prior.id, codec);
        expect(Option.isSome(byId) && byId.value.value).toEqual(prior);
        const latest = yield* a.cache.latest(kind, scope, codec);
        expect(Option.isSome(latest) && latest.value.value).toEqual(reused);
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
        yield* a.history.keep(
          docA,
          {
            read: "families.loaded",
            argsKey: '{"scope":"all"}',
            answer: makeAnswer({ count: 10 }, 1, "eval-1"),
            inputs: NO_INPUTS,
          },
          [],
        );
        yield* a.history.keep(
          docA,
          {
            read: "families.loaded",
            argsKey: '{"scope":"all"}',
            answer: makeAnswer({ count: 12 }, 2, "eval-2"),
            inputs: NO_INPUTS,
          },
          [],
        );
        yield* a.history.keep(
          docA,
          {
            read: "schedules.grid",
            argsKey: '{"id":"s1"}',
            answer: makeAnswer({ rows: 5 }, 3, "eval-3"),
            inputs: NO_INPUTS,
          },
          [],
        );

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

        // A corrupt publication blob is a gap scoped to that answer: never served, and never hiding
        // the point's other answers or its Work.
        const pubAnswerBytes = new TextEncoder().encode(
          JSON.stringify(makeAnswer({ count: 12 }, 2, "eval-2")),
        );
        a.controls.blobs.corrupt(
          sha256Hex(pubAnswerBytes),
          new TextEncoder().encode("tampered-json"),
        );
        const damaged = Option.getOrThrow(yield* a.history.at(p1.id));
        expect(damaged.gaps).toEqual([
          { role: "publication", reason: "corrupt", subject: "families.loaded" },
        ]);
        expect(damaged.publications.map((p) => p.read)).toEqual(["schedules.grid"]);
        expect(damaged.work.find((w) => w.key.route === "rooms")?.doc).toEqual({
          rooms: [{ id: "r1", cfm: 400 }],
        });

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
          requireLive(new Headers({ [HISTORY_POINT_HEADER]: p1.id })),
        );
        expect(Exit.isFailure(fenceExit)).toBe(true);
        if (Exit.isFailure(fenceExit)) {
          const err = Option.getOrUndefined(Cause.findErrorOption(fenceExit.cause));
          expect(err).toBeInstanceOf(Refused);
          expect(err?.status).toBe(409);
          expect(err?.problem).toBe("history.read-only");
        }
        yield* requireLive(new Headers());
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
          Layer.provide(spaceObservationsLayer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(AuthorityDb, Context.get(baseCtx, AuthorityDb)),
              flakyBlobsLayer,
              workRoutesLayer,
              FactClock.layer(),
            ),
          ),
        );
        const ctx = yield* Layer.build(historyLayer);
        const history = Context.get(ctx, CheckpointHistory);
        const doc = docKey("worker-defect");

        // First keep triggers a defect inside BlobStore.put; worker MUST stay alive.
        yield* history.keep(
          doc,
          {
            read: "defect.first",
            argsKey: "{}",
            answer: makeAnswer({ step: 1 }, 1, "eval-1"),
            inputs: NO_INPUTS,
          },
          [],
        );
        // Second keep + record must succeed cleanly without hanging.
        yield* history.keep(
          doc,
          {
            read: "defect.second",
            argsKey: "{}",
            answer: makeAnswer({ step: 2 }, 2, "eval-2"),
            inputs: NO_INPUTS,
          },
          [],
        );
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

  const boundedHistory = (limits: Partial<CheckpointHistoryLimitsConfig>) =>
    Layer.build(
      checkpointHistoryLayerWith(limits).pipe(
        Layer.provide(spaceObservationsLayer),
        Layer.provide(Layer.mergeAll(workRoutesLayer, FactClock.layer())),
        Layer.provideMerge(createInMemoryTestLayer().layer),
      ),
    );

  effectTest(
    "pruning an unreadable index removes only its key, and malformed Work stays a scoped gap",
    () =>
      Effect.gen(function* () {
        const ctx = yield* boundedHistory({ maxPointsPerDocument: 2 });
        const history = Context.get(ctx, CheckpointHistory);
        const db = Context.get(ctx, AuthorityDb);
        const doc = docKey("damaged-index");
        const capture = () => history.record(doc, { kind: "captured" });
        const first = yield* capture();
        const second = yield* capture();
        const damaged = `${second.id}:000000`;
        yield* db.tx("damage-index-and-work", (tx) => {
          const damagedIndex = tx
            .update(historyKv)
            .set({ value: JSON.stringify({ id: second.id }) })
            .where(
              and(
                eq(historyKv.ns, "history_doc_point"),
                eq(historyKv.key, `${doc}\0${padSeq(first.seq)}`),
              ),
            )
            .returning({ key: historyKv.key })
            .all();
          expect(damagedIndex).toHaveLength(1);
          tx.insert(historyKv)
            .values({ ns: "history_work", key: damaged, value: "{" })
            .returning({ key: historyKv.key })
            .all();
        });
        const third = yield* capture();
        expect(yield* history.list(doc)).toEqual([third, second]);
        expect(Option.getOrThrow(yield* history.at(first.id)).point).toEqual(first);
        expect(Option.getOrThrow(yield* history.at(second.id)).gaps).toEqual([
          { role: "work", subject: "*", reason: "corrupt" },
        ]);
        yield* capture();
        expect(Option.isNone(yield* history.at(second.id))).toBe(true);
        expect(
          yield* db.read((tx) =>
            tx.select().from(historyKv).where(eq(historyKv.key, damaged)).all(),
          ),
        ).toEqual([]);
      }),
  );

  effectTest(
    "CheckpointHistory enforces configurable maxPointsPerDocument pruning and atomic maxBytes refusal",
    () =>
      Effect.gen(function* () {
        // 1. Per-document retention cap prunes oldest points atomically while keeping newest intact.
        const pruneCtx = yield* boundedHistory({ maxPointsPerDocument: 3 });
        const pruneHistory = Context.get(pruneCtx, CheckpointHistory);
        const doc = docKey("retention-cap");

        const recordedIds: string[] = [];
        for (let i = 1; i <= 5; i++) {
          yield* pruneHistory.keep(
            doc,
            {
              read: "retention.probe",
              argsKey: "{}",
              answer: makeAnswer({ n: i }, i, `eval-${i}`),
              inputs: NO_INPUTS,
            },
            [],
          );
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
        const byteCtx = yield* boundedHistory({ maxBytes: 4_000, maxPointsPerDocument: 100 });
        const byteHistory = Context.get(byteCtx, CheckpointHistory);
        const byteAuthority = Context.get(byteCtx, AuthorityDb);
        const capDoc = docKey("byte-cap");

        let keptCount = 0;
        let refusedCount = 0;
        for (let i = 0; i < 6; i++) {
          yield* byteHistory.keep(
            capDoc,
            {
              read: "byte.probe",
              argsKey: "{}",
              answer: makeAnswer({ i, pad: String(i).repeat(600) }, i + 1, `cap-${i}`),
              inputs: NO_INPUTS,
            },
            [],
          );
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
          // A refused seal writes no answer row, not even a `withdrawn` one.
          pubs: db
            .select({ key: peDbSchema.kv.key })
            .from(peDbSchema.kv)
            .where(eq(peDbSchema.kv.ns, "history_answer"))
            .all().length,
        }));
        expect(kvCounts.points).toBe(keptCount);
        expect(kvCounts.pubs).toBe(keptCount);
      }),
  );
});

describe("HeavyReadCache reclamation never reaches retained Space observation bytes", () => {
  effectTest(
    "a zero-byte cache budget empties the disposable pool; the shared retained digest stays",
    () =>
      Effect.gen(function* () {
        const mem = createInMemoryTestLayer({ serviceName: "space-reclaim" });
        const ctx = yield* Layer.build(
          Layer.mergeAll(
            spaceObservationsLayer,
            heavyReadCacheLayer.pipe(
              Layer.provide(
                Layer.succeed(HeavyReadCacheLimits, {
                  ...HeavyReadCacheLimits.defaultValue(),
                  maxBytes: 0,
                }),
              ),
            ),
          ).pipe(Layer.provideMerge(mem.layer)),
        );
        const store = Context.get(ctx, SpaceObservations);
        const cache = Context.get(ctx, HeavyReadCache);
        const host = docKey("space");
        const basis = {
          key: host,
          source: host,
          fence: { incarnationId: "i", openId: "o", keyEpoch: 0 },
          revision: 4,
        };
        const scene = new TextEncoder().encode("PSC1 shared");
        const { record } = yield* store.publish({
          manifest: {
            schema: SPACE_OBSERVATION_SCHEMA,
            origin: { kind: "observed" },
            inputSchema: "pe.space-capture/1",
            ruleVersion: "space-rules/1",
            observedAt: "2026-12-16T10:00:00.000Z",
            host: basis,
            sources: [
              {
                placement: { hostDocumentKey: host, linkUniqueId: null },
                basis,
                availability: "loaded",
                toHost: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
                openWorksets: "",
              },
            ],
            chunks: [],
            scene: { sha256: sha256Hex(scene), sizeBytes: scene.byteLength },
            replay: {
              schemaVersion: 1,
              observedAt: "2026-12-16T10:00:00.000Z",
              ruleVersion: "space-rules/1",
              frame: "host-internal-ft",
              basis: {
                hostDocumentKey: host,
                fence: basis.fence,
                revision: 4,
                sources: [
                  {
                    placement: { hostDocumentKey: host },
                    documentKey: host,
                    revision: { kind: "observed", changeRevision: 4, opening: basis.fence, basis },
                    toHost: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
                    availability: "loaded",
                    openWorksets: "",
                  },
                ],
              },
              searches: [],
              coverage: [],
              sources: [
                {
                  sourceIndex: 0,
                  kind: "Host",
                  placement: { hostDocumentKey: host },
                  documentKey: host,
                  elements: [],
                },
              ],
              chunks: [],
            },
          },
          chunks: new Map(),
          scene,
        });
        const key = cacheKey(HEAVY_READ_KINDS.spaceScene, host, sha256Hex(scene));
        yield* cache.put(key, bytesCacheCodec, scene);
        expect(yield* cache.get(key, bytesCacheCodec)).toEqual(Option.none());
        expect(yield* Context.get(ctx, CacheBlobStore).get(sha256Hex(scene))).toEqual(
          Option.none(),
        );
        const read = Option.getOrThrow(yield* store.readVerifiedObservation(record.observationId));
        expect(read.kind === "verified" && read.scene).toEqual(scene);
      }),
  );
});

describe("Immutable partial Space pictures cache by digest within their own bound", () => {
  const sceneCache = (kinds?: HeavyReadCacheLimitsConfig["kinds"]) =>
    Effect.gen(function* () {
      const mem = createInMemoryTestLayer({ serviceName: "space-scene-bound" });
      const ctx = yield* Layer.build(
        heavyReadCacheLayer.pipe(
          Layer.provide(
            Layer.succeed(HeavyReadCacheLimits, {
              ...HeavyReadCacheLimits.defaultValue(),
              ...(kinds ? { kinds } : {}),
            }),
          ),
          Layer.provideMerge(mem.layer),
        ),
      );
      return Context.get(ctx, HeavyReadCache);
    });
  const picture = (i: number, size: number) => {
    const bytes = new Uint8Array(size).fill(i % 251);
    bytes.set(new TextEncoder().encode(`PSC1 ${i}`));
    return bytes;
  };
  const putScenes = (cache: HeavyReadCache["Service"], count: number, size: number) =>
    Effect.gen(function* () {
      const keys = [];
      for (let i = 0; i < count; i++) {
        const bytes = picture(i, size);
        const key = cacheKey(HEAVY_READ_KINDS.spaceScene, docKey("space"), sha256Hex(bytes));
        yield* cache.put(key, bytesCacheCodec, bytes);
        yield* TestClock.adjust(1);
        keys.push(key);
      }
      return keys;
    });
  const held = (cache: HeavyReadCache["Service"], keys: ReadonlyArray<CacheKey>) =>
    Effect.forEach(keys, (key) => cache.get(key, bytesCacheCodec)).pipe(
      Effect.map((reads) => reads.map(Option.isSome)),
    );

  effectTest("the default keeps the newest 32 pictures and evicts the oldest first", () =>
    Effect.gen(function* () {
      expect(SPACE_SCENE_CACHE_LIMITS).toEqual({ maxBytes: 512 * 1024 * 1024, maxEntries: 32 });
      const cache = yield* sceneCache();
      const schedule = cacheKey(HEAVY_READ_KINDS.schedule, docKey("space"), "grid");
      yield* cache.put(schedule, jsonCacheCodec<{ rows: number }>(), { rows: 3 });
      const keys = yield* putScenes(cache, 40, 1024);
      const kept = yield* held(cache, keys);
      expect(kept.slice(0, 8)).toEqual(Array(8).fill(false));
      expect(kept.slice(8)).toEqual(Array(32).fill(true));
      // The bound is per kind: other disposable reads stay inside the shared pool.
      expect(Option.isSome(yield* cache.get(schedule, jsonCacheCodec<{ rows: number }>()))).toBe(
        true,
      );
    }),
  );

  effectTest("the byte bound evicts pictures before the entry bound is reached", () =>
    Effect.gen(function* () {
      const cache = yield* sceneCache({
        [HEAVY_READ_KINDS.spaceScene]: { maxBytes: 4 * 1024, maxEntries: 32 },
      });
      const keys = yield* putScenes(cache, 10, 1024);
      expect(yield* held(cache, keys)).toEqual([...Array(6).fill(false), ...Array(4).fill(true)]);
    }),
  );
});
