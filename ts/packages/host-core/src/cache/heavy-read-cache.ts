import { and, asc, desc, eq, inArray, like, sql, isNotNull, type SQL } from "drizzle-orm";
import { Clock, Context, Effect, Layer, Option } from "effect";
import { CacheBlobStore, CacheDb, type Sha256 } from "../ports.ts";
import { sha256Hex } from "../sha256.ts";
import {
  HeavyReadCache,
  Refused,
  type CacheCodec,
  type CacheReclaimed,
  type Cached,
  type CacheKey,
  type Observation,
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

/** Default disposable byte budget across `HEAVY_READ_KINDS` entries (1 GiB). */
export const DEFAULT_MAX_CACHE_BYTES = 1024 * 1024 * 1024;
/** Default age after which an entry (by its last write) is reclaimed (30 days). */
export const DEFAULT_MAX_CACHE_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Immutable partial Space pictures with no retained capture cache by digest within these bounds
 * (settled decision 4). A missing picture is a miss that shows missing sources; never clearance.
 */
export const SPACE_SCENE_CACHE_LIMITS = { maxBytes: 512 * 1024 * 1024, maxEntries: 32 } as const;

export interface HeavyReadCacheLimitsConfig {
  readonly maxBytes: number;
  readonly maxAgeMs: number;
  /** Tighter per-kind bounds inside the pool; overflow drops that kind's oldest entries. */
  readonly kinds: Readonly<
    Record<string, { readonly maxBytes: number; readonly maxEntries: number }>
  >;
}

/** Byte, age and per-kind bounds `HeavyReadCache.reclaim` enforces on its disposable pool. */
export const HeavyReadCacheLimits = Context.Reference<HeavyReadCacheLimitsConfig>(
  "pe/HeavyReadCacheLimits",
  {
    defaultValue: () => ({
      maxBytes: DEFAULT_MAX_CACHE_BYTES,
      maxAgeMs: DEFAULT_MAX_CACHE_AGE_MS,
      kinds: { [HEAVY_READ_KINDS.spaceScene]: SPACE_SCENE_CACHE_LIMITS },
    }),
  },
);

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

/** SQLite's default bound-parameter ceiling is far above this; chunks keep `IN (...)` small. */
const IN_CHUNK = 500;
const chunked = <A>(items: ReadonlyArray<A>): A[][] =>
  Array.from({ length: Math.ceil(items.length / IN_CHUNK) }, (_, i) =>
    items.slice(i * IN_CHUNK, (i + 1) * IN_CHUNK),
  );

/**
 * Construct an isolated `HeavyReadCache` instance over `CacheDb` and its disposable
 * `CacheBlobStore`. No byte it writes is an authority byte, so reclamation can unlink freely.
 */
export const makeHeavyReadCache: Effect.Effect<
  HeavyReadCache["Service"],
  never,
  CacheDb | CacheBlobStore
> = Effect.gen(function* () {
  const cacheDb = yield* CacheDb;
  const blobs = yield* CacheBlobStore;
  const limits = yield* HeavyReadCacheLimits;
  const maxBytes = Math.max(0, Math.trunc(limits.maxBytes));
  const maxAgeMs = Math.max(0, Math.trunc(limits.maxAgeMs));
  const kindLimits = new Map(
    Object.entries(limits.kinds).map(([kind, bound]) => [toStoredKind(kind), bound]),
  );
  /** Digests a `put` is writing: reclamation neither drops their row nor unlinks their bytes. */
  const inFlight = new Map<string, number>();
  const hold = (sha: string) => inFlight.set(sha, (inFlight.get(sha) ?? 0) + 1);
  const release = (sha: string) => {
    const left = (inFlight.get(sha) ?? 1) - 1;
    if (left > 0) inFlight.set(sha, left);
    else inFlight.delete(sha);
  };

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
  ): Effect.fn.Return<Cached<A>, Refused> {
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
    const sha = sha256Hex(bytes);
    yield* write(key, sha, bytes, observation);
    return { value, blob: { sha256: sha, sizeBytes: bytes.byteLength }, reused: false };
  });

  const write = (key: CacheKey, sha: Sha256, bytes: Uint8Array, observation?: Observation) =>
    Effect.acquireUseRelease(
      Effect.sync(() => hold(sha)),
      () => store(key, sha, bytes, observation),
      () => Effect.sync(() => release(sha)),
    ).pipe(Effect.andThen(reclaim));

  const store = Effect.fn("HeavyReadCache.store")(function* (
    key: CacheKey,
    sha: Sha256,
    bytes: Uint8Array,
    observation?: Observation,
  ): Effect.fn.Return<void, Refused> {
    const blob = yield* blobs.put(sha, bytes).pipe(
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
  });

  /**
   * One cache transaction picks what goes: unreferenced blob rows, rows older than `maxAgeMs`, then
   * the oldest until each bounded kind fits its own bytes and entries and the pool fits `maxBytes`. Rows go first; bytes are unlinked after commit, and a
   * digest a `put` holds is skipped both times. A failed unlink leaves an orphan the shell's open
   * sweep removes. Losing a cache byte is a miss, never a wrong answer.
   */
  const reclaim: Effect.Effect<CacheReclaimed> = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const picked = yield* cacheDb
      .tx("heavy-cache.reclaim", (tx) => {
        const rows = tx
          .select({
            sha256: cacheBlob.sha256,
            kind: cacheBlob.kind,
            sizeBytes: cacheBlob.sizeBytes,
            lastSeenMs: cacheBlob.lastSeenMs,
          })
          .from(cacheBlob)
          .orderBy(asc(cacheBlob.lastSeenMs), asc(cacheBlob.sha256))
          .all();
        const referenced = new Set(
          tx
            .selectDistinct({ sha: cacheReading.blobSha })
            .from(cacheReading)
            .where(isNotNull(cacheReading.blobSha))
            .all()
            .map((row) => row.sha),
        );
        let total = rows.reduce((sum, row) => sum + row.sizeBytes, 0);
        const held = new Map<string, { bytes: number; entries: number }>();
        for (const row of rows) {
          const tally = held.get(row.kind) ?? { bytes: 0, entries: 0 };
          tally.bytes += row.sizeBytes;
          tally.entries += 1;
          held.set(row.kind, tally);
        }
        const drop = rows.filter((row) => {
          if (inFlight.has(row.sha256)) return false;
          const bound = kindLimits.get(row.kind);
          const tally = held.get(row.kind)!;
          const go =
            !referenced.has(row.sha256) ||
            nowMs - row.lastSeenMs > maxAgeMs ||
            total > maxBytes ||
            (bound !== undefined &&
              (tally.bytes > bound.maxBytes || tally.entries > bound.maxEntries));
          if (go) {
            total -= row.sizeBytes;
            tally.bytes -= row.sizeBytes;
            tally.entries -= 1;
          }
          return go;
        });
        let dropped = 0;
        for (const part of chunked(drop.map((row) => row.sha256))) {
          dropped += tx
            .delete(cacheReading)
            .where(
              and(
                inArray(cacheReading.blobSha, part),
                like(cacheReading.kind, `${HRC_KIND_PREFIX}%`),
              ),
            )
            .returning({ id: cacheReading.id })
            .all().length;
          tx.delete(cacheBlob)
            .where(inArray(cacheBlob.sha256, part))
            .returning({ sha256: cacheBlob.sha256 })
            .all();
        }
        return { drop, rows: dropped };
      })
      .pipe(Effect.orElseSucceed(() => ({ drop: [], rows: 0 })));
    let removed = 0;
    let bytes = 0;
    for (const row of picked.drop) {
      if (!isSha256(row.sha256) || inFlight.has(row.sha256)) continue;
      const ok = yield* blobs.remove(row.sha256).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (ok) {
        removed += 1;
        bytes += row.sizeBytes;
      }
    }
    return { rows: picked.rows, blobs: removed, bytes };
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
    putVerified: (key, sha256, bytes) => write(key, sha256, bytes),
    held: (kind) =>
      lookup(
        kind,
        isNotNull(cacheReading.blobSha),
        kindLimits.get(toStoredKind(kind))?.maxEntries ?? 32,
      ).pipe(Effect.map((rows) => rows.flatMap((r) => (isSha256(r.blobSha) ? [r.blobSha] : [])))),
    byId: (kind, id, codec) => find(kind, eq(cacheReading.observationId, id), codec),
    latest: (kind, scope, codec) => find(kind, eq(cacheReading.scopeKey, scope), codec),
    history,
    invalidateScope,
    reclaim,
  });
});

/** Scoped `HeavyReadCache` Layer over `CacheDb` and `CacheBlobStore`. */
export const heavyReadCacheLayer: Layer.Layer<HeavyReadCache, never, CacheDb | CacheBlobStore> =
  Layer.effect(HeavyReadCache, makeHeavyReadCache);
