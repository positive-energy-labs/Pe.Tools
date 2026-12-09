import { mkdirSync } from "node:fs";
import { dirname, toNamespacedPath } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AnyRelations, EmptyRelations } from "drizzle-orm";
import { drizzle, type NodeSQLiteDatabase } from "drizzle-orm/node-sqlite";
import { PeSqliteError, toPeSqliteError } from "./error.ts";

export type SqliteSynchronousMode = "FULL" | "NORMAL";

export type DrizzleDb<TRelations extends AnyRelations = EmptyRelations> =
  NodeSQLiteDatabase<TRelations> & {
    readonly $client: DatabaseSync;
  };

export interface OpenSqliteOptions<TRelations extends AnyRelations = EmptyRelations> {
  /** Filesystem path to the SQLite database file, or `":memory:"`. */
  readonly path: string;
  /** Durability mode (`"FULL"` for authority `pe.db`, `"NORMAL"` for derived `cache.db`). Default `"FULL"`. */
  readonly synchronous?: SqliteSynchronousMode;
  /** SQLite busy timeout in milliseconds. Default `5000`. */
  readonly busyTimeoutMs?: number;
  /** Enforce foreign key constraints (`PRAGMA foreign_keys = ON`). Default `true`. */
  readonly foreignKeys?: boolean;
  /** Optional Drizzle v1 relational query config (`defineRelations(...)`). */
  readonly relations?: TRelations;
}

export interface OpenedSqliteDatabase<TRelations extends AnyRelations = EmptyRelations> {
  readonly raw: DatabaseSync;
  readonly db: DrizzleDb<TRelations>;
  readonly path: string;
  readonly isClosed: boolean;
  readonly close: () => void;
}

const isMemoryPath = (path: string): boolean =>
  path === ":memory:" || path.startsWith("file::memory:");

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

/**
 * Decode a computed SQLite integer at the Drizzle query boundary (`sql\`...\`.mapWith(decodeSafeInteger)`).
 * `drizzle-orm/node-sqlite` enables `setReadBigInts(true)` on mapped queries, so raw `sql` integer
 * expressions arrive as `bigint` rather than `number`. Fails loudly outside JS safe-integer bounds.
 */
export function decodeSafeInteger(value: unknown): number {
  if (typeof value === "bigint") {
    if (value > MAX_SAFE_BIGINT || value < MIN_SAFE_BIGINT) {
      throw new RangeError(`SQLite integer ${value} exceeds JS safe integer bounds`);
    }
    return Number(value);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new RangeError(`SQLite integer ${value} is not a safe integer`);
    }
    return value;
  }
  throw new TypeError(`Expected SQLite integer (bigint or number), got ${typeof value}`);
}

/**
 * Open a `node:sqlite` `DatabaseSync` handle wrapped with `drizzle-orm/node-sqlite`,
 * configuring WAL (verified on readback for file-backed DBs), `synchronous`,
 * `foreign_keys`, and `busy_timeout`.
 */
export function openSqliteDatabase<TRelations extends AnyRelations = EmptyRelations>(
  options: OpenSqliteOptions<TRelations>,
): OpenedSqliteDatabase<TRelations> {
  const {
    path,
    synchronous = "FULL",
    busyTimeoutMs = 5000,
    foreignKeys = true,
    relations,
  } = options;

  if (!isMemoryPath(path)) {
    mkdirSync(dirname(path), { recursive: true });
  }

  let raw: DatabaseSync;
  try {
    // Windows: the `\\?\` form lifts MAX_PATH (260) for the file and its `-wal`/`-shm` siblings, which
    // deep state paths (recordings) exceed. On POSIX `toNamespacedPath` returns the path unchanged.
    raw = new DatabaseSync(isMemoryPath(path) ? path : toNamespacedPath(path));
  } catch (error) {
    throw toPeSqliteError("open", error);
  }

  try {
    const clampedBusyMs = Math.max(0, Math.trunc(busyTimeoutMs));
    raw.exec(`PRAGMA busy_timeout = ${clampedBusyMs};`);
    raw.exec(`PRAGMA foreign_keys = ${foreignKeys ? "ON" : "OFF"};`);

    if (!isMemoryPath(path)) {
      const row = raw.prepare("PRAGMA journal_mode = WAL").get() as
        | { readonly journal_mode?: unknown }
        | undefined;
      const mode = typeof row?.journal_mode === "string" ? row.journal_mode.toLowerCase() : "";
      if (mode !== "wal") {
        throw new PeSqliteError({
          operation: "open:journal_mode",
          code: "SQLITE_JOURNAL_MODE_MISMATCH",
          constraint: null,
          message: `Expected WAL journal_mode for ${path}, got "${mode || "unknown"}".`,
        });
      }
    }

    raw.exec(`PRAGMA synchronous = ${synchronous};`);
  } catch (error) {
    try {
      raw.close();
    } catch {
      // Preserve the primary configuration failure.
    }
    throw toPeSqliteError("open:pragma", error);
  }

  const db = drizzle({
    client: raw,
    ...(relations !== undefined ? { relations } : {}),
  }) as DrizzleDb<TRelations>;

  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    raw.close();
  };

  return {
    raw,
    db,
    path,
    get isClosed() {
      return closed;
    },
    close,
  };
}
