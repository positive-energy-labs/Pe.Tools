import { AuthorityDb, type AuthorityFence, type CoreDb, type Sync } from "@pe/host-core";
import {
  createAsyncWalCheckpointer,
  openPeDb,
  type AsyncWalCheckpointer,
  type OpenPeDbOptions,
  type PeDb,
} from "@pe/host-internal/sqlite";
import { type Duration, Effect, Layer } from "effect";
import { runSyncDb } from "./sqlite-error.ts";

export interface DesktopAuthorityDbOptions extends OpenPeDbOptions {
  /** Periodic passive WAL checkpoint interval (off-thread worker). Omit or set `null` to disable background timer. */
  readonly walCheckpointInterval?: Duration.Input | null;
}

/** Wrap an already-opened `PeDb` (`synchronous=FULL`, discard fence file, incarnation) as `AuthorityDb`. */
export function makeDesktopAuthorityDb(
  peDb: PeDb,
  checkpointer?: AsyncWalCheckpointer,
): AuthorityDb["Service"] {
  let writeCount = 0;

  const read = <A>(f: (db: CoreDb) => Sync<A>) => runSyncDb("authority", "read", () => f(peDb.db));

  const tx = <A>(label: string, f: (tx: CoreDb) => Sync<A>) =>
    runSyncDb("authority", label, () => {
      let result!: A;
      peDb.db.transaction(
        (txDb) => {
          result = f(txDb);
          if (result instanceof Promise) {
            throw new TypeError(`authority.db tx "${label}" must finish synchronously`);
          }
        },
        { behavior: "immediate" },
      );
      writeCount++;
      if (checkpointer && writeCount % 250 === 0) {
        void checkpointer.checkpoint().catch(() => {});
      }
      return result;
    });

  const fence = runSyncDb<AuthorityFence>("authority", "fence", () => {
    const admission = peDb.admission();
    if (!admission.open) return { open: false, reason: admission.reason };
    return { open: true, discardedAt: peDb.discardedAt() };
  });

  return AuthorityDb.of({
    incarnation: peDb.incarnation,
    fence,
    read,
    tx,
  });
}

/**
 * Scoped desktop `AuthorityDb` Layer over `pe.db`.
 * Preserves `synchronous=FULL`, external discard fence file, and off-thread passive WAL checkpointer.
 */
export function desktopAuthorityDbLayer(
  path: string,
  options?: DesktopAuthorityDbOptions,
): Layer.Layer<AuthorityDb> {
  return Layer.effect(
    AuthorityDb,
    Effect.gen(function* () {
      const peDb = yield* Effect.acquireRelease(
        Effect.sync(() => openPeDb(path, options)),
        (db) => Effect.sync(() => db.close()),
      );
      const checkpointer = yield* Effect.acquireRelease(
        Effect.sync(() => createAsyncWalCheckpointer(peDb.path)),
        (worker) => Effect.promise(() => worker.close()),
      );
      const interval = options?.walCheckpointInterval;
      if (interval !== undefined && interval !== null) {
        yield* Effect.forever(
          Effect.sleep(interval).pipe(
            Effect.andThen(
              Effect.tryPromise({
                try: () => checkpointer.checkpoint(),
                catch: () => undefined,
              }).pipe(Effect.ignore),
            ),
          ),
        ).pipe(Effect.forkScoped);
      }
      return makeDesktopAuthorityDb(peDb, checkpointer);
    }),
  );
}
