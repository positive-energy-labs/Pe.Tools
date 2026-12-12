import { DbError } from "@pe/host-core";
import { PeSqliteError, toPeSqliteError } from "@pe/host-internal/sqlite";
import { Effect } from "effect";

type DbKind = "authority" | "cache";
type DbErrorCode = "busy" | "constraint" | "corrupt" | "closed" | "unknown";

interface CauseRecord {
  readonly code?: unknown;
  readonly errcode?: unknown;
  readonly message?: unknown;
  readonly cause?: unknown;
}

const asRecord = (value: unknown): CauseRecord | null =>
  typeof value === "object" && value !== null ? (value as CauseRecord) : null;

/** True when `error` (or a wrapped `.cause`, e.g. `DrizzleQueryError`) originated in SQLite. */
function isSqliteError(error: unknown): boolean {
  if (error instanceof PeSqliteError) return true;
  const visited = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== undefined && current !== null; depth++) {
    if (visited.has(current)) break;
    visited.add(current);
    const rec = asRecord(current);
    if (!rec) break;
    if (typeof rec.errcode === "number") return true;
    if (rec.code === "ERR_SQLITE_ERROR") return true;
    if (typeof rec.code === "string" && rec.code.startsWith("SQLITE_")) return true;
    if (
      rec.code === "ERR_INVALID_STATE" &&
      typeof rec.message === "string" &&
      /database is not open|closed/i.test(rec.message)
    ) {
      return true;
    }
    current = rec.cause;
  }
  return false;
}

function classifyCode(sqlite: PeSqliteError): DbErrorCode {
  if (sqlite.code === "SQLITE_BUSY" || sqlite.code === "SQLITE_LOCKED") return "busy";
  if (
    sqlite.code === "SQLITE_CLOSED" ||
    (sqlite.code === "ERR_INVALID_STATE" && /database is not open|closed/i.test(sqlite.message))
  ) {
    return "closed";
  }
  if (sqlite.code === "SQLITE_CORRUPT" || sqlite.code === "SQLITE_NOTADB") return "corrupt";
  if (
    sqlite.code.startsWith("SQLITE_CONSTRAINT") ||
    sqlite.constraint !== null ||
    /constraint failed/i.test(sqlite.message)
  ) {
    return "constraint";
  }
  return "unknown";
}

function toDbError(db: DbKind, label: string, error: unknown): DbError {
  const sqlite = toPeSqliteError(label, error);
  return new DbError({
    db,
    label,
    code: classifyCode(sqlite),
    cause: error,
  });
}

/**
 * Execute a synchronous SQLite callback on the calling fiber.
 * SQLite errors fail as `DbError`; any other throw stays a defect (after SQLite rollback).
 */
export function runSyncDb<A>(db: DbKind, label: string, run: () => A): Effect.Effect<A, DbError> {
  return Effect.suspend(() => {
    try {
      const value = run();
      if (value instanceof Promise) {
        return Effect.die(new TypeError(`${db}.db callback "${label}" must finish synchronously`));
      }
      return Effect.succeed(value);
    } catch (error) {
      if (isSqliteError(error)) return Effect.fail(toDbError(db, label, error));
      return Effect.die(error);
    }
  });
}
