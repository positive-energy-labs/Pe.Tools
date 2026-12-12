import { CacheDb, DbError, type CoreDb, type Sync } from "@pe/host-core";
import { openCacheDbSync, type OpenedSqliteDatabase } from "@pe/host-internal/sqlite";
import { Effect, Layer } from "effect";
import { runSyncDb } from "./sqlite-error.ts";

/** Wrap an already-opened `cache.db` handle as `CacheDb`. */
export function makeDesktopCacheDb(opened: OpenedSqliteDatabase): CacheDb["Service"] {
  const closedError = (label: string) => new DbError({ db: "cache", label, code: "closed" });

  const read = <A>(f: (db: CoreDb) => Sync<A>) =>
    Effect.suspend(() =>
      opened.isClosed
        ? Effect.fail(closedError("read"))
        : runSyncDb("cache", "read", () => f(opened.db)),
    );

  const tx = <A>(label: string, f: (tx: CoreDb) => Sync<A>) =>
    Effect.suspend(() =>
      opened.isClosed
        ? Effect.fail(closedError(label))
        : runSyncDb("cache", label, () => {
            let result!: A;
            opened.db.transaction(
              (txDb) => {
                result = f(txDb);
                if (result instanceof Promise) {
                  throw new TypeError(`cache.db tx "${label}" must finish synchronously`);
                }
              },
              { behavior: "immediate" },
            );
            return result;
          }),
    );

  return CacheDb.of({ read, tx });
}

/** Scoped desktop `CacheDb` Layer over `openCacheDbSync` (WAL, `synchronous=NORMAL`). */
export function desktopCacheDbLayer(dbPath: string): Layer.Layer<CacheDb> {
  return Layer.effect(
    CacheDb,
    Effect.acquireRelease(
      Effect.sync(() => openCacheDbSync(dbPath)),
      (opened) => Effect.sync(() => opened.close()),
    ).pipe(Effect.map(makeDesktopCacheDb)),
  );
}
