import { DbError } from "@pe/host-core";
import {
  classifySqliteErrorCode,
  syncSqliteTransaction,
  type SyncTransactionDb,
} from "@pe/host-internal/sqlite";
import { Effect } from "effect";

type DbKind = "authority" | "cache";

export function runSyncDb<A>(db: DbKind, label: string, run: () => A): Effect.Effect<A, DbError> {
  return Effect.suspend(() => {
    try {
      const value = run();
      if (value instanceof Promise) {
        return Effect.die(new TypeError(`${db}.db callback "${label}" must finish synchronously`));
      }
      return Effect.succeed(value);
    } catch (error) {
      const code = classifySqliteErrorCode(error);
      return code ? Effect.fail(new DbError({ db, label, code, cause: error })) : Effect.die(error);
    }
  });
}

export function runSyncTx<TTx, A>(
  dbKind: DbKind,
  label: string,
  db: SyncTransactionDb<TTx>,
  fn: (tx: TTx) => A,
): Effect.Effect<A, DbError> {
  return runSyncDb(dbKind, label, () => syncSqliteTransaction(db, `${dbKind}.db:${label}`, fn));
}
