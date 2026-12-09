import type { DatabaseSync } from "node:sqlite";
import type { AnyRelations, EmptyRelations } from "drizzle-orm";
import type { NodeSQLiteTransaction } from "drizzle-orm/node-sqlite";
import { Effect, type Scope } from "effect";
import { PeSqliteError, toPeSqliteError } from "./error.ts";
import { applyEmbeddedMigrations, type SqliteMigration } from "./migrate.ts";
import { openSqliteDatabase, type DrizzleDb, type OpenSqliteOptions } from "./open.ts";
import { yieldEventLoopEffect } from "./yield.ts";

export type SqliteCheckpointMode = "PASSIVE" | "FULL" | "RESTART" | "TRUNCATE";

export interface SqliteCheckpointResult {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
}

export interface SqliteIntegrityResult {
  readonly ok: boolean;
  readonly messages: readonly string[];
}

export interface SqliteHandleConfig<
  TRelations extends AnyRelations = EmptyRelations,
> extends OpenSqliteOptions<TRelations> {
  readonly migrations?: readonly SqliteMigration[];
  readonly expectedTriggers?: readonly string[];
}

export interface SqliteHandle<TRelations extends AnyRelations = EmptyRelations> {
  readonly path: string;
  readonly raw: DatabaseSync;
  readonly db: DrizzleDb<TRelations>;
  readonly query: <A>(
    label: string,
    fn: (db: DrizzleDb<TRelations>, raw: DatabaseSync) => A,
  ) => Effect.Effect<A, PeSqliteError>;
  readonly write: <A>(
    label: string,
    fn: (tx: NodeSQLiteTransaction<TRelations>, raw: DatabaseSync) => A,
  ) => Effect.Effect<A, PeSqliteError>;
  readonly integrityCheck: () => Effect.Effect<SqliteIntegrityResult, PeSqliteError>;
  readonly checkpoint: (
    mode?: SqliteCheckpointMode,
  ) => Effect.Effect<SqliteCheckpointResult, PeSqliteError>;
}

const VALID_CHECKPOINT_MODES = new Set<SqliteCheckpointMode>([
  "PASSIVE",
  "FULL",
  "RESTART",
  "TRUNCATE",
]);

/**
 * Acquire a scoped SQLite handle backed by `node:sqlite` + `drizzle-orm/node-sqlite`.
 *
 * - Applies embedded migrations and verifies `expectedTriggers` before returning.
 * - Closes the underlying `DatabaseSync` handle on Scope exit (preventing Windows `EBUSY`).
 * - Every `write()` executes inside a `BEGIN IMMEDIATE` transaction and unconditionally
 *   yields one `setImmediate` tick before resolving so back-to-back writes never starve
 *   Node's event loop.
 */
export const makeSqliteHandle = <TRelations extends AnyRelations = EmptyRelations>(
  config: SqliteHandleConfig<TRelations>,
): Effect.Effect<SqliteHandle<TRelations>, PeSqliteError, Scope.Scope> =>
  Effect.gen(function* () {
    const opened = yield* Effect.acquireRelease(
      Effect.try({
        try: () => {
          const handle = openSqliteDatabase(config);
          try {
            if (
              (config.migrations && config.migrations.length > 0) ||
              (config.expectedTriggers && config.expectedTriggers.length > 0)
            ) {
              applyEmbeddedMigrations(handle.raw, config.migrations ?? [], {
                expectedTriggers: config.expectedTriggers,
              });
            }
          } catch (error) {
            handle.close();
            throw error;
          }
          return handle;
        },
        catch: (error) => toPeSqliteError("open", error),
      }),
      (handle) => Effect.sync(() => handle.close()),
    );

    const ensureOpen = (operation: string): void => {
      if (opened.isClosed) {
        throw new PeSqliteError({
          operation,
          code: "SQLITE_CLOSED",
          constraint: null,
          message: `SQLite handle for ${opened.path} is closed.`,
        });
      }
    };

    const query = <A>(
      label: string,
      fn: (db: DrizzleDb<TRelations>, raw: DatabaseSync) => A,
    ): Effect.Effect<A, PeSqliteError> =>
      Effect.try({
        try: () => {
          ensureOpen(`query:${label}`);
          return fn(opened.db, opened.raw);
        },
        catch: (error) => toPeSqliteError(`query:${label}`, error),
      }).pipe(Effect.withSpan(`sqlite.query.${label}`));

    const write = <A>(
      label: string,
      fn: (tx: NodeSQLiteTransaction<TRelations>, raw: DatabaseSync) => A,
    ): Effect.Effect<A, PeSqliteError> =>
      Effect.try({
        try: () => {
          ensureOpen(`write:${label}`);
          let result!: A;
          opened.db.transaction(
            (tx) => {
              result = fn(tx, opened.raw);
            },
            { behavior: "immediate" },
          );
          return result;
        },
        catch: (error) => toPeSqliteError(`write:${label}`, error),
      }).pipe(Effect.ensuring(yieldEventLoopEffect), Effect.withSpan(`sqlite.write.${label}`));

    const integrityCheck = (): Effect.Effect<SqliteIntegrityResult, PeSqliteError> =>
      Effect.try({
        try: () => {
          ensureOpen("integrityCheck");
          const rows = opened.raw.prepare("PRAGMA integrity_check").all() as readonly {
            readonly integrity_check?: unknown;
          }[];
          const messages = rows.map((row) => String(row.integrity_check ?? ""));
          return {
            ok: messages.length === 1 && messages[0] === "ok",
            messages,
          };
        },
        catch: (error) => toPeSqliteError("integrityCheck", error),
      }).pipe(Effect.withSpan("sqlite.integrityCheck"));

    const checkpoint = (
      mode: SqliteCheckpointMode = "PASSIVE",
    ): Effect.Effect<SqliteCheckpointResult, PeSqliteError> =>
      Effect.try({
        try: () => {
          ensureOpen(`checkpoint:${mode}`);
          if (!VALID_CHECKPOINT_MODES.has(mode)) {
            throw new PeSqliteError({
              operation: "checkpoint",
              code: "SQLITE_INVALID_CHECKPOINT_MODE",
              constraint: null,
              message: `Invalid WAL checkpoint mode "${String(mode)}".`,
            });
          }
          const row = opened.raw.prepare(`PRAGMA wal_checkpoint(${mode})`).get() as
            | {
                readonly busy?: unknown;
                readonly log?: unknown;
                readonly checkpointed?: unknown;
              }
            | undefined;
          return {
            busy: Number(row?.busy ?? 0),
            log: Number(row?.log ?? 0),
            checkpointed: Number(row?.checkpointed ?? 0),
          };
        },
        catch: (error) => toPeSqliteError(`checkpoint:${mode}`, error),
      }).pipe(Effect.withSpan(`sqlite.checkpoint.${mode}`));

    return {
      path: opened.path,
      raw: opened.raw,
      db: opened.db,
      query,
      write,
      integrityCheck,
      checkpoint,
    };
  });
