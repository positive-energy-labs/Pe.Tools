import { and, desc, eq, like } from "drizzle-orm";
import { Cause, Clock, Deferred, Effect, Exit, Layer, Option } from "effect";
import { BlobStore, CacheDb, type Sha256 } from "../ports.ts";
import { sha256Hex } from "../sha256.ts";
import {
  HeavyReadCache,
  Refused,
  type CacheCodec,
  type Cached,
  type CacheKey,
} from "../services.ts";
import { cacheBlob, cacheReading } from "./schema.ts";

/** Canonical heavy-read cache kinds unified onto `HeavyReadCache`. */
export const HEAVY_READ_KINDS = {
  loadedFamilies: "loaded-families",
  schedule: "schedule",
  takeoff: "takeoff",
  ductsRetained: "ducts-retained",
  spaceScene: "space-scene",
} as const;

export type HeavyReadKind = (typeof HEAVY_READ_KINDS)[keyof typeof HEAVY_READ_KINDS];

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** JSON codec over UTF-8 bytes; throws on invalid JSON or failed validator (treated as cache miss). */
export function jsonCacheCodec<A>(validate?: (raw: unknown) => A): CacheCodec<A> {
  return {
    encode: (value) => {
      const json = JSON.stringify(value);
      if (json === undefined) throw new TypeError("HeavyReadCache JSON value is not serializable");
      return textEncoder.encode(json);
    },
    decode: (bytes) => {
      const parsed: unknown = JSON.parse(textDecoder.decode(bytes));
      return validate ? validate(parsed) : (parsed as A);
    },
  };
}

/** Raw binary codec for `.bin` payloads (e.g. 3D Space PSC1 scene geometry). */
export const bytesCacheCodec: CacheCodec<Uint8Array> = {
  encode: (value) => new Uint8Array(value),
  decode: (bytes) => new Uint8Array(bytes),
};

/** Build a canonical `CacheKey` by hashing any stable string/JSON inputs into its `Sha256` digest. */
export function cacheKey(kind: string, scope: string, digestInput: string | Uint8Array): CacheKey {
  return {
    kind,
    scope,
    digest: sha256Hex(digestInput),
  };
}

const HRC_KIND_PREFIX = "hrc:";

/** Namespace every `HeavyReadCache` kind under `hrc:` so rows never collide with sibling `cache.db` `reading` rows (e.g. `kept:*` captures). */
const toStoredKind = (kind: string): string =>
  kind.startsWith(HRC_KIND_PREFIX) ? kind : `${HRC_KIND_PREFIX}${kind}`;

const rowIdFor = (key: CacheKey): string =>
  `hrc:${sha256Hex(`${toStoredKind(key.kind)}\0${key.scope}\0${key.digest}`)}`;

const flightKeyFor = (key: CacheKey): string =>
  `${toStoredKind(key.kind)}\0${key.scope}\0${key.digest}`;

type FlightOutcome =
  | { readonly _tag: "ready"; readonly value: Cached<unknown> }
  | { readonly _tag: "leader-interrupted" };

/** Zero-padded sortable stamp so `ORDER BY completed_at DESC` is deterministic even at equal `Clock` ms. */
const sortableStamp = (nowMs: number, seq: number): string =>
  `${String(Math.max(0, Math.trunc(nowMs))).padStart(16, "0")}:${String(seq).padStart(12, "0")}`;

const isSha256 = (value: string | null): value is Sha256 =>
  value !== null && /^[0-9a-f]{64}$/.test(value);

/**
 * Construct an isolated `HeavyReadCache` instance over `CacheDb` and `BlobStore`.
 * Holds all single-flight state inside this closure (zero module globals).
 */
export const makeHeavyReadCache: Effect.Effect<
  HeavyReadCache["Service"],
  never,
  CacheDb | BlobStore
> = Effect.gen(function* () {
  const cacheDb = yield* CacheDb;
  const blobs = yield* BlobStore;

  let writeSeq = 0;
  const flights = new Map<string, Deferred.Deferred<FlightOutcome, Refused>>();

  const decodeStored = <A>(
    blobSha: string | null,
    codec: CacheCodec<A>,
  ): Effect.Effect<Option.Option<Cached<A>>> =>
    Effect.gen(function* () {
      if (!isSha256(blobSha)) return Option.none<Cached<A>>();
      const maybeBytes = yield* blobs
        .get(blobSha)
        .pipe(Effect.catch(() => Effect.succeed(Option.none<Uint8Array>())));
      if (Option.isNone(maybeBytes)) return Option.none<Cached<A>>();
      const bytes = maybeBytes.value;
      const decoded = yield* Effect.try({
        try: () => codec.decode(bytes),
        catch: () => undefined,
      }).pipe(Effect.option);
      if (Option.isNone(decoded)) return Option.none<Cached<A>>();
      return Option.some<Cached<A>>({
        value: decoded.value,
        blob: { sha256: blobSha, sizeBytes: bytes.byteLength },
        reused: true,
      });
    });

  const get = Effect.fn("HeavyReadCache.get")(function* <A>(
    key: CacheKey,
    codec: CacheCodec<A>,
  ): Effect.fn.Return<Option.Option<Cached<A>>> {
    const id = rowIdFor(key);
    const storedKind = toStoredKind(key.kind);
    const row = yield* cacheDb
      .read((db) =>
        db
          .select({ blobSha: cacheReading.blobSha })
          .from(cacheReading)
          .where(
            and(
              eq(cacheReading.id, id),
              eq(cacheReading.kind, storedKind),
              eq(cacheReading.state, "ready"),
            ),
          )
          .limit(1)
          .get(),
      )
      .pipe(Effect.catch(() => Effect.succeed(undefined)));
    if (!row) return Option.none<Cached<A>>();
    return yield* decodeStored(row.blobSha, codec);
  });

  const put = Effect.fn("HeavyReadCache.put")(function* <A>(
    key: CacheKey,
    codec: CacheCodec<A>,
    value: A,
  ): Effect.fn.Return<Cached<A>, Refused> {
    const bytes = yield* Effect.try({
      try: () => codec.encode(value),
      catch: () =>
        new Refused({
          problem: "cache.encode",
          message: `Failed to encode cache entry for kind '${key.kind}'`,
          status: 500,
        }),
    });
    const blob = yield* blobs.put(bytes, false).pipe(
      Effect.mapError(
        () =>
          new Refused({
            problem: "cache.unavailable",
            message: `Cache blob storage failed for kind '${key.kind}'`,
            status: 503,
          }),
      ),
    );
    const nowMs = yield* Clock.currentTimeMillis;
    const stamp = sortableStamp(nowMs, ++writeSeq);
    const id = rowIdFor(key);
    const storedKind = toStoredKind(key.kind);
    const metadataJson = JSON.stringify({
      digest: key.digest,
      sizeBytes: blob.sizeBytes,
      storedMs: nowMs,
    });
    yield* cacheDb
      .tx("heavy-cache.put", (tx) => {
        tx.insert(cacheBlob)
          .values({
            sha256: blob.sha256,
            kind: storedKind,
            sizeBytes: blob.sizeBytes,
            createdMs: nowMs,
            lastSeenMs: nowMs,
          })
          .onConflictDoUpdate({
            target: cacheBlob.sha256,
            set: { lastSeenMs: nowMs },
          })
          .returning({ sha256: cacheBlob.sha256 })
          .all();
        tx.insert(cacheReading)
          .values({
            id,
            kind: storedKind,
            scopeKey: key.scope,
            documentKey: null,
            filterKey: key.digest,
            blobSha: blob.sha256,
            state: "ready",
            pointerSlot: null,
            capturedAt: stamp,
            completedAt: stamp,
            metadataJson,
          })
          .onConflictDoUpdate({
            target: cacheReading.id,
            set: {
              blobSha: blob.sha256,
              state: "ready",
              completedAt: stamp,
              metadataJson,
            },
          })
          .returning({ id: cacheReading.id })
          .all();
      })
      .pipe(
        Effect.mapError(
          () =>
            new Refused({
              problem: "cache.unavailable",
              message: `Cache index write failed for kind '${key.kind}'`,
              status: 503,
            }),
        ),
      );
    return { value, blob, reused: false };
  });

  const getOrCompute = Effect.fn("HeavyReadCache.getOrCompute")(function* <A, R>(
    key: CacheKey,
    codec: CacheCodec<A>,
    compute: Effect.Effect<A, Refused, R>,
  ): Effect.fn.Return<Cached<A>, Refused, R> {
    const fKey = flightKeyFor(key);

    for (;;) {
      const cached = yield* get(key, codec);
      if (Option.isSome(cached)) return cached.value;

      // Claiming the flight slot and installing `onExit` share one uninterruptible section so a
      // leader cannot be interrupted after inserting into `flights` without settling joiners.
      const step = yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const existing = flights.get(fKey);
          if (existing) return { _tag: "join" as const, deferred: existing };

          const fresh = yield* Deferred.make<FlightOutcome, Refused>();
          flights.set(fKey, fresh);

          // Leader runs `compute` -> `put`, settling the shared Deferred on EVERY exit. If the
          // leader is interrupted (e.g. client disconnect), joiners receive `leader-interrupted`
          // and loop to elect a new leader rather than failing; domain `Refused` errors propagate.
          const value = yield* restore(
            Effect.gen(function* () {
              const doubleChecked = yield* get(key, codec);
              if (Option.isSome(doubleChecked)) return doubleChecked.value;
              const computed = yield* compute;
              return yield* put(key, codec, computed);
            }),
          ).pipe(
            Effect.onExit((exit) =>
              Effect.gen(function* () {
                if (flights.get(fKey) === fresh) flights.delete(fKey);
                const waiterExit: Exit.Exit<FlightOutcome, Refused> = Exit.isSuccess(exit)
                  ? Exit.succeed({ _tag: "ready", value: { ...exit.value, reused: true } })
                  : Cause.hasInterruptsOnly(exit.cause)
                    ? Exit.succeed({ _tag: "leader-interrupted" })
                    : Exit.failCause(exit.cause);
                yield* Deferred.done(fresh, waiterExit);
              }),
            ),
          );
          return { _tag: "lead" as const, value };
        }),
      );

      if (step._tag === "lead") return step.value;
      const outcome = yield* Deferred.await(step.deferred);
      if (outcome._tag === "leader-interrupted") continue;
      return { ...(outcome.value as Cached<A>), reused: true };
    }
  });

  const latest = Effect.fn("HeavyReadCache.latest")(function* <A>(
    kind: string,
    scope: string,
    codec: CacheCodec<A>,
  ): Effect.fn.Return<Option.Option<Cached<A> & { readonly digest: Sha256 }>> {
    const storedKind = toStoredKind(kind);
    const row = yield* cacheDb
      .read((db) =>
        db
          .select({
            blobSha: cacheReading.blobSha,
            filterKey: cacheReading.filterKey,
          })
          .from(cacheReading)
          .where(
            and(
              eq(cacheReading.kind, storedKind),
              eq(cacheReading.scopeKey, scope),
              eq(cacheReading.state, "ready"),
            ),
          )
          .orderBy(desc(cacheReading.completedAt))
          .limit(1)
          .get(),
      )
      .pipe(Effect.catch(() => Effect.succeed(undefined)));
    if (!row || !isSha256(row.filterKey)) return Option.none();
    const decoded = yield* decodeStored(row.blobSha, codec);
    if (Option.isNone(decoded)) return Option.none();
    return Option.some({
      ...decoded.value,
      digest: row.filterKey,
    });
  });

  const invalidateScope = Effect.fn("HeavyReadCache.invalidateScope")(function* (
    scope: string,
    kind?: string,
  ): Effect.fn.Return<number> {
    const deleted = yield* cacheDb
      .tx("heavy-cache.invalidate-scope", (tx) => {
        const predicate =
          kind === undefined
            ? and(eq(cacheReading.scopeKey, scope), like(cacheReading.kind, `${HRC_KIND_PREFIX}%`))
            : and(eq(cacheReading.scopeKey, scope), eq(cacheReading.kind, toStoredKind(kind)));
        return tx.delete(cacheReading).where(predicate).returning({ id: cacheReading.id }).all();
      })
      .pipe(Effect.catch(() => Effect.succeed([] as const)));
    return deleted.length;
  });

  return HeavyReadCache.of({
    getOrCompute,
    get,
    put,
    latest,
    invalidateScope,
  });
});

/** Scoped `HeavyReadCache` Layer over `CacheDb` and `BlobStore`. */
export const heavyReadCacheLayer: Layer.Layer<HeavyReadCache, never, CacheDb | BlobStore> =
  Layer.effect(HeavyReadCache, makeHeavyReadCache);
