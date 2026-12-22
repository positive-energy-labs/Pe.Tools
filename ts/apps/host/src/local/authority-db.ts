import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { StateDirectory, StateRoot } from "@pe/host-contracts/storage-types";
import { desktopPeDbPath, resolveDesktopHostConfig } from "../desktop-config.ts";
import { AuthorityDb, type AuthorityFence, type CoreDb, type Sync } from "@pe/host-core";
import {
  createAsyncWalCheckpointer,
  findOpenSharedPeDb,
  sharedPeDb,
  syncSqliteTransaction,
  type AsyncWalCheckpointer,
  type PeDb,
} from "@pe/host-internal/sqlite";
import { type Duration, Effect, Layer } from "effect";
import { runSyncDb } from "./sqlite-error.ts";

export interface DesktopAuthorityDbOptions {
  readonly walCheckpointInterval?: Duration.Input | null;
}

function makeDesktopAuthorityDb(peDb: PeDb, checkpointer?: AsyncWalCheckpointer) {
  let writeCount = 0;
  const readSync = <A>(f: (db: CoreDb) => A) => f(peDb.db);
  const txSync = <A>(label: string, f: (tx: CoreDb) => A) => {
    const value = syncSqliteTransaction(peDb.db, label, f);
    if (++writeCount % 250 === 0 && checkpointer) void checkpointer.checkpoint().catch(() => {});
    return value;
  };
  const read = <A>(f: (db: CoreDb) => Sync<A>) => runSyncDb("authority", "read", () => readSync(f));
  const tx = <A>(label: string, f: (tx: CoreDb) => Sync<A>) =>
    runSyncDb("authority", label, () => txSync(label, f));

  const fence = runSyncDb<AuthorityFence>("authority", "fence", () => {
    const admission = peDb.admission();
    if (!admission.open) return { open: false, reason: admission.reason };
    return { open: true, discardedAt: peDb.discardedAt() };
  });

  return {
    ...AuthorityDb.of({ incarnation: peDb.incarnation, fence, read, tx }),
    readSync,
    txSync,
  };
}
type DesktopAuthority = ReturnType<typeof makeDesktopAuthorityDb>;
const authorities = new WeakMap<PeDb, DesktopAuthority>();

export function authorityForState(root: StateRoot | StateDirectory, create: true): DesktopAuthority;
export function authorityForState(
  root: StateRoot | StateDirectory,
  create: false,
): DesktopAuthority | undefined;
export function authorityForState(root: StateRoot | StateDirectory, create: boolean) {
  const stateDir = resolve("machine" in root ? root.machine.state : root.state);
  const hostDir = join(stateDir, "host");
  const sub = "path" in root ? relative(hostDir, root.path) : "";
  let path: string;
  if (sub && !sub.startsWith("..") && !isAbsolute(sub)) {
    path = join(hostDir, sub.split(/[\\/]/)[0]!, "pe.db");
  } else {
    const active = findOpenSharedPeDb(hostDir);
    path = active?.path ?? join(stateDir, "pe.db");
    if (!active) {
      try {
        const config = resolveDesktopHostConfig();
        if (resolve(config.stateTree().state) === stateDir) path = desktopPeDbPath(config);
      } catch {}
    }
  }
  const open = findOpenSharedPeDb(path);
  if (!open && !create && !existsSync(path)) return undefined;
  const peDb = open ?? sharedPeDb(path);
  const db = authorities.get(peDb) ?? makeDesktopAuthorityDb(peDb);
  authorities.set(peDb, db);
  return db;
}

export function desktopAuthorityDbLayer(
  path: string,
  options?: DesktopAuthorityDbOptions,
): Layer.Layer<AuthorityDb> {
  return Layer.effect(
    AuthorityDb,
    Effect.gen(function* () {
      const peDb = yield* Effect.sync(() => sharedPeDb(path));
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
      return yield* Effect.acquireRelease(
        Effect.sync(() => {
          const db = makeDesktopAuthorityDb(peDb, checkpointer);
          authorities.set(peDb, db);
          return db;
        }),
        (db) =>
          Effect.sync(() => {
            if (authorities.get(peDb) === db) authorities.delete(peDb);
          }),
      );
    }),
  );
}
