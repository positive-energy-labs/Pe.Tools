import { Schema } from "effect";

const SQLITE_ERROR_CODES: Readonly<Record<number, string>> = {
  1: "SQLITE_ERROR",
  5: "SQLITE_BUSY",
  6: "SQLITE_LOCKED",
  8: "SQLITE_READONLY",
  11: "SQLITE_CORRUPT",
  13: "SQLITE_FULL",
  14: "SQLITE_CANTOPEN",
  19: "SQLITE_CONSTRAINT",
  26: "SQLITE_NOTADB",
  275: "SQLITE_CONSTRAINT_CHECK",
  787: "SQLITE_CONSTRAINT_FOREIGNKEY",
  1299: "SQLITE_CONSTRAINT_NOTNULL",
  1555: "SQLITE_CONSTRAINT_PRIMARYKEY",
  2067: "SQLITE_CONSTRAINT_UNIQUE",
};

const CONSTRAINT_PATTERN = /^(?:([A-Z ]+)\s+)?constraint failed(?::\s*(.+))?$/i;

/**
 * Typed SQLite failure surfaced by `@pe/host-internal/sqlite`.
 * Unwraps nested `DrizzleQueryError` -> `node:sqlite` causes to expose the
 * underlying SQLite error code, violated constraint name, and clean message.
 */
export class PeSqliteError extends Schema.TaggedError<PeSqliteError>()("PeSqliteError", {
  operation: Schema.String,
  code: Schema.String,
  constraint: Schema.NullOr(Schema.String),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

interface SqliteCauseLike {
  readonly code?: unknown;
  readonly errcode?: unknown;
  readonly errstr?: unknown;
  readonly message?: unknown;
  readonly cause?: unknown;
}

const asRecord = (value: unknown): SqliteCauseLike | null =>
  typeof value === "object" && value !== null ? (value as SqliteCauseLike) : null;

/** Walk `.cause` links (DrizzleQueryError wraps node:sqlite errors 1–2 levels deep). */
const unwrapSqliteCause = (error: unknown): SqliteCauseLike | null => {
  const visited = new Set<unknown>();
  let current: unknown = error;
  let fallback: SqliteCauseLike | null = null;
  for (let depth = 0; depth < 8 && current !== undefined && current !== null; depth++) {
    if (visited.has(current)) break;
    visited.add(current);
    const rec = asRecord(current);
    if (!rec) break;
    fallback = rec;
    if (typeof rec.errcode === "number" || rec.code === "ERR_SQLITE_ERROR") return rec;
    current = rec.cause;
  }
  return fallback;
};

const extractConstraint = (message: string): string | null => {
  const match = CONSTRAINT_PATTERN.exec(message.trim());
  if (!match) return null;
  const detail = match[2]?.trim();
  if (detail) return detail;
  const kind = match[1]?.trim();
  return kind ? kind.toUpperCase() : null;
};

const resolveSqliteCode = (rec: SqliteCauseLike | null): string => {
  if (rec && typeof rec.errcode === "number") {
    return SQLITE_ERROR_CODES[rec.errcode] ?? `SQLITE_ERR_${rec.errcode}`;
  }
  if (rec && typeof rec.code === "string" && rec.code.length > 0) {
    return rec.code;
  }
  return "SQLITE_ERROR";
};

/** Map an unknown SQLite/Drizzle exception into a typed {@link PeSqliteError}. */
export const toPeSqliteError = (operation: string, error: unknown): PeSqliteError => {
  if (error instanceof PeSqliteError) return error;
  const root = unwrapSqliteCause(error);
  const message =
    root && typeof root.message === "string" && root.message.length > 0
      ? root.message
      : error instanceof Error
        ? error.message
        : String(error);
  const code = resolveSqliteCode(root);
  const constraint = extractConstraint(message);
  return new PeSqliteError({
    operation,
    code,
    constraint,
    message,
    cause: error,
  });
};
