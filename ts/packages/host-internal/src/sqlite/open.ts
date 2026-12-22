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
  readonly path: string;
  readonly synchronous?: SqliteSynchronousMode;
  readonly busyTimeoutMs?: number;
  readonly foreignKeys?: boolean;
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

// FOOTGUN: Drizzle enables setReadBigInts on mapped node:sqlite queries. Unconverted computed integers arrive as bigint.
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
    // FOOTGUN: Deep Windows paths can put SQLite's WAL and SHM files beyond MAX_PATH even if the database itself fits.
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
    } catch {}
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
