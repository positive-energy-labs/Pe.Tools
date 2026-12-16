import { dirname, join } from "node:path";
import { CacheBlobStore, CacheDb, DbError, type CoreDb, type Sync } from "@pe/host-core";
import { cacheBlob } from "@pe/host-core/cache";
import { openCacheDbSync, type OpenedSqliteDatabase } from "@pe/host-internal/sqlite";
import { Context, Effect, Layer } from "effect";
import { makeDesktopCacheBlobStore } from "./blob-store.ts";
import { runSyncDb, runSyncTx } from "./sqlite-error.ts";

/** Wrap an already-opened `cache.db` handle as `CacheDb`. */
function makeDesktopCacheDb(opened: OpenedSqliteDatabase): CacheDb["Service"] {
  const closedError = (label: string) => new DbError({ db: "cache", label, code: "closed" });

  const read = <A>(f: (db: CoreDb) => Sync<A>) =>
    Effect.suspend(() =>
      opened.isClosed
        ? Effect.fail(closedError("read"))
        : runSyncDb("cache", "read", () => f(opened.db)),
    );

  const tx = <A>(label: string, f: (tx: CoreDb) => Sync<A>) =>
    Effect.suspend(() =>
      opened.isClosed ? Effect.fail(closedError(label)) : runSyncTx("cache", label, opened.db, f),
    );

  return CacheDb.of({ read, tx });
}

/**
 * Scoped desktop `CacheDb` (`openCacheDbSync`: WAL, `synchronous=NORMAL`) and its disposable
 * `CacheBlobStore`, rooted beside the db file (`<dir of cache.db>/disposable/blobs/sha256/...`): a
 * folder of its own, so it never coincides with the authority CAS even when both share a directory. At open, every pool byte without a `blob` row is unlinked: a wiped (reset) cache.db
 * or a reclaim that crashed before its unlinks leaves no bytes behind.
 */
export function desktopCacheDbLayer(
  dbPath: string,
  blobsRoot: string = join(dirname(dbPath), "disposable"),
): Layer.Layer<CacheDb | CacheBlobStore> {
  return Layer.effectContext(
    Effect.acquireRelease(
      Effect.sync(() => openCacheDbSync(dbPath)),
      (opened) => Effect.sync(() => opened.close()),
    ).pipe(
      Effect.map((opened) => {
        const pool = makeDesktopCacheBlobStore(blobsRoot);
        const known = new Set(
          opened.db
            .select({ sha256: cacheBlob.sha256 })
            .from(cacheBlob)
            .all()
            .map((row) => row.sha256),
        );
        pool.sweep((sha256) => known.has(sha256));
        return Context.make(CacheDb, makeDesktopCacheDb(opened)).pipe(
          Context.add(CacheBlobStore, pool),
        );
      }),
    ),
  );
}
