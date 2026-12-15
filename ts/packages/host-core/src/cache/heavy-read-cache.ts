import { and, desc, eq, like, sql, isNotNull, type SQL } from "drizzle-orm";
import { Clock, Context, Effect, Layer, Option, type Scope } from "effect";
import { BlobError, BlobStore, CacheDb, type BlobRef, type Sha256 } from "../ports.ts";
import { sha256Hex } from "../sha256.ts";
import {
  HeavyReadCache,
  Refused,
  type CacheCodec,
  type Cached,
  type CacheKey,
  type Observation,
} from "../services.ts";
import { cacheBlob, cacheReading } from "./schema.ts";

/** The publisher rechecks the admitted opening inside the SQLite transaction, after async blob I/O. */
export const PublicationCurrent = Context.Reference<(() => boolean) | undefined>(
  "pe/PublicationCurrent",
  {
    defaultValue: () => undefined,
  },
);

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

const isSha256 = (value: string | null): value is Sha256 =>
  value !== null && /^[0-9a-f]{64}$/.test(value);

/**
 * Construct an isolated `HeavyReadCache` instance over `CacheDb` and `BlobStore`.
 */
export const makeHeavyReadCache: Effect.Effect<
  HeavyReadCache["Service"],
  never,
  CacheDb | BlobStore
> = Effect.gen(function* () {
  const cacheDb = yield* CacheDb;
  const blobs = yield* BlobStore;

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

  const lookup = (kind: string, predicate: SQL, limit: number) =>
    cacheDb
      .read((db) =>
        db
          .select({
            blobSha: cacheReading.blobSha,
            digest: cacheReading.filterKey,
            id: cacheReading.observationId,
            capturedAt: cacheReading.capturedAt,
          })
          .from(cacheReading)
          .where(
            and(
              eq(cacheReading.kind, toStoredKind(kind)),
              eq(cacheReading.state, "ready"),
              predicate,
            ),
          )
          .orderBy(desc(cacheReading.seq))
          .limit(limit)
          .all(),
      )
      .pipe(Effect.orElseSucceed(() => []));

  const find = Effect.fn("HeavyReadCache.find")(function* <A>(
    kind: string,
    predicate: SQL,
    codec: CacheCodec<A>,
  ) {
    const [row] = yield* lookup(kind, predicate, 1);
    if (!row || !isSha256(row.digest)) return Option.none<Cached<A> & { digest: Sha256 }>();
    const digest = row.digest;
    return Option.map(yield* decodeStored(row.blobSha, codec), (hit) => ({ ...hit, digest }));
  });

  const history = Effect.fn("HeavyReadCache.history")(function* (
    kind: string,
    scope: string,
    limit: number,
  ) {
    const rows = yield* lookup(
      kind,
      and(eq(cacheReading.scopeKey, scope), isNotNull(cacheReading.observationId))!,
      limit,
    );
    const history: Observation[] = [];
    for (const { id, capturedAt, blobSha, digest } of rows) {
      if (!isSha256(id) || !isSha256(blobSha) || !isSha256(digest)) continue;
      const blob = yield* blobs.stat(blobSha).pipe(Effect.orElseSucceed(Option.none));
      if (Option.isSome(blob)) history.push({ id, capturedAt });
    }
    return history;
  });

  const put = Effect.fn("HeavyReadCache.put")(function* <A>(
    key: CacheKey,
    codec: CacheCodec<A>,
    value: A,
    observation?: Observation,
  ): Effect.fn.Return<Cached<A>, Refused, Scope.Scope> {
    if (observation && !isSha256(observation.id))
      return yield* new Refused({
        problem: "cache.id",
        status: 400,
        message: "Invalid observation SHA-256",
      });
    const bytes = yield* Effect.try({
      try: () => codec.encode(value),
      catch: () =>
        new Refused({
          problem: "cache.encode",
          message: `Failed to encode cache entry for kind '${key.kind}'`,
          status: 500,
        }),
    });
    const current = yield* PublicationCurrent;
    const prepared: Effect.Effect<{ blob: BlobRef; publish?: () => void }, BlobError, Scope.Scope> =
      current
        ? blobs.stageCache(bytes)
        : blobs.put(bytes, false).pipe(Effect.map((blob) => ({ blob })));
    const { blob, publish } = yield* prepared.pipe(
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
    const stamp = new Date(nowMs).toISOString();
    const id = rowIdFor(key);
    const storedKind = toStoredKind(key.kind);
    const metadataJson = JSON.stringify({
      digest: key.digest,
      sizeBytes: blob.sizeBytes,
      storedMs: nowMs,
    });
    const saved = yield* cacheDb
      .tx("heavy-cache.put", (tx) => {
        if (current && !current()) return false;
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
        // SQLite assigns the order inside this transaction, including re-saves and equal clocks.
        const row = {
          id,
          kind: storedKind,
          scopeKey: key.scope,
          filterKey: key.digest,
          blobSha: blob.sha256,
          observationId: observation?.id ?? null,
          capturedAt: observation?.capturedAt ?? stamp,
          completedAt: stamp,
          metadataJson,
        };
        tx.insert(cacheReading)
          .values(row)
          .onConflictDoUpdate({ target: cacheReading.id, set: { ...row, seq: sql`excluded.seq` } })
          .returning({ id: cacheReading.id })
          .all();
        // Final rename and both inserts run in the same synchronous turn. A failed
        // rename rolls back SQLite, and stale candidates never acquire a shared path.
        publish?.();
        return true;
      })
      .pipe(
        Effect.catchDefect((error) =>
          error instanceof BlobError ? Effect.fail(error) : Effect.die(error),
        ),
        Effect.mapError(
          () =>
            new Refused({
              problem: "cache.unavailable",
              message: `Cache index write failed for kind '${key.kind}'`,
              status: 503,
            }),
        ),
      );
    if (!saved)
      return yield* new Refused({
        problem: "read.refresh-needed",
        message: "Revit changed before publication.",
        status: 409,
      });
    return { value, blob, reused: false };
  }, Effect.scoped);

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
        const detached = tx
          .update(cacheReading)
          .set({ scopeKey: null })
          .where(and(predicate, isNotNull(cacheReading.observationId)))
          .returning({ id: cacheReading.id })
          .all();
        const deleted = tx
          .delete(cacheReading)
          .where(predicate)
          .returning({ id: cacheReading.id })
          .all();
        return detached.length + deleted.length;
      })
      .pipe(Effect.catch(() => Effect.succeed(0)));
    return deleted;
  });

  return HeavyReadCache.of({
    get: (key, codec) =>
      find(
        key.kind,
        and(eq(cacheReading.id, rowIdFor(key)), eq(cacheReading.scopeKey, key.scope))!,
        codec,
      ),
    put,
    byId: (kind, id, codec) => find(kind, eq(cacheReading.observationId, id), codec),
    latest: (kind, scope, codec) => find(kind, eq(cacheReading.scopeKey, scope), codec),
    history,
    invalidateScope,
  });
});

/** Scoped `HeavyReadCache` Layer over `CacheDb` and `BlobStore`. */
export const heavyReadCacheLayer: Layer.Layer<HeavyReadCache, never, CacheDb | BlobStore> =
  Layer.effect(HeavyReadCache, makeHeavyReadCache);
