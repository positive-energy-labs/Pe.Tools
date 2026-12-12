/**
 * Typed JSON and log state stored in `pe.db` `kv` (`WITHOUT ROWID`, primary key `(ns, key)`).
 * Shares the host's one `sharedPeDb` handle under `<state>/host/<serviceName>/pe.db`, falling
 * back to `<state>/pe.db` for standalone synthetic `StateRoot` fixtures.
 */
import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { and, desc, eq, gte, lt, lte, sql } from "drizzle-orm";
import { StateUnavailable } from "@pe/host-contracts/node/kinds";
import type { StateDirectory, StatePath, StateRoot } from "@pe/host-contracts/storage-types";
import {
  decodeSafeInteger,
  findOpenSharedPeDb,
  peDbSchema,
  sharedPeDb,
  type PeDb,
  type PeDbConnection,
} from "@pe/host-internal/sqlite";
import type { z } from "zod";
import { desktopPeDbPath, resolveDesktopHostConfig } from "./desktop-config.ts";

const { kv } = peDbSchema;
const warned = new Set<string>();

const statePathOf = (root: StateRoot | StateDirectory): StatePath =>
  "machine" in root ? root.machine.state : root.state;

const resolveDb = (root: StateRoot | StateDirectory): { path: string; open?: PeDb } => {
  const stateDir = resolve(statePathOf(root));
  const scopeDir = resolve("path" in root ? root.path : root.state);
  const relFromHost = relative(join(stateDir, "host"), scopeDir);
  if (relFromHost && !relFromHost.startsWith("..") && !isAbsolute(relFromHost)) {
    const service = relFromHost.split(/[\\/]/)[0]!;
    const path = join(stateDir, "host", service, "pe.db");
    return { path, open: findOpenSharedPeDb(path) };
  }
  const openHost = findOpenSharedPeDb(join(stateDir, "host"));
  if (openHost) return { path: openHost.path, open: openHost };
  try {
    const cfg = resolveDesktopHostConfig();
    if (resolve(cfg.stateTree().state) === stateDir) {
      const path = desktopPeDbPath(cfg);
      return { path, open: findOpenSharedPeDb(path) };
    }
  } catch {
    // No desktop lane configured (e.g., standalone synthetic StateRoot test fixture).
  }
  const path = join(stateDir, "pe.db");
  return { path, open: findOpenSharedPeDb(path) };
};

const openForRead = (root: StateRoot | StateDirectory): PeDb | undefined => {
  const { path, open } = resolveDb(root);
  if (open) return open;
  if (!existsSync(path)) return undefined;
  try {
    return sharedPeDb(path);
  } catch (error) {
    throw new StateUnavailable(statePathOf(root), error);
  }
};

const openForWrite = (root: StateRoot | StateDirectory): PeDb => {
  const { path, open } = resolveDb(root);
  if (open) return open;
  try {
    return sharedPeDb(path);
  } catch (error) {
    throw new StateUnavailable(statePathOf(root), error);
  }
};

const warnInvalid = (ns: string, key: string, error: unknown) => {
  const id = `${ns}/${key}`;
  if (warned.has(id)) return;
  warned.add(id);
  const reason = error instanceof Error ? error.message : String(error);
  console.warn(`Ignored saved state pe.db#${id}: ${reason.replace(/\s+/g, " ").slice(0, 500)}`);
};

const decodeJson = <T>(
  ns: string,
  key: string,
  raw: string,
  schema: z.ZodType<T>,
): T | undefined => {
  try {
    return schema.parse(JSON.parse(raw));
  } catch (error) {
    warnInvalid(ns, key, error);
    return undefined;
  }
};

const readRow = (db: PeDbConnection, ns: string, key: string): string | undefined =>
  db
    .select({ value: kv.value })
    .from(kv)
    .where(and(eq(kv.ns, ns), eq(kv.key, key)))
    .limit(1)
    .get()?.value;

const upsertRow = (db: PeDbConnection, ns: string, key: string, value: string): void => {
  db.insert(kv)
    .values({ ns, key, value })
    .onConflictDoUpdate({ target: [kv.ns, kv.key], set: { value } })
    .run();
};

/** Portable POSIX relative scope key under `state` (no drive letters or backslashes). */
export function stateScopeKey(root: StateRoot | StateDirectory): string {
  if (!("path" in root)) return "root";
  const rel = relative(root.machine.state, root.path).replaceAll("\\", "/");
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : "root";
}

export function readKvJson<T>(
  root: StateRoot | StateDirectory,
  ns: string,
  key: string,
  schema: z.ZodType<T>,
): T | undefined {
  const db = openForRead(root);
  if (!db) return undefined;
  let raw: string | undefined;
  try {
    raw = readRow(db.db, ns, key);
  } catch (error) {
    throw new StateUnavailable(statePathOf(root), error);
  }
  return raw === undefined ? undefined : decodeJson(ns, key, raw, schema);
}

export function writeKvJson<T>(
  root: StateRoot | StateDirectory,
  ns: string,
  key: string,
  value: T,
  schema?: z.ZodType<T>,
): T {
  const valid = schema ? schema.parse(value) : value;
  const serialized = JSON.stringify(valid);
  const db = openForWrite(root);
  try {
    db.transaction(`kv.${ns}`, (tx) => upsertRow(tx, ns, key, serialized));
  } catch (error) {
    throw new StateUnavailable(statePathOf(root), error);
  }
  return valid;
}

export function updateKvJson<T>(
  root: StateRoot | StateDirectory,
  ns: string,
  key: string,
  schema: z.ZodType<T>,
  edit: (current: T | undefined) => T | undefined,
): T | undefined {
  const db = openForWrite(root);
  let callerError: unknown;
  let hasCallerError = false;
  try {
    return db.transaction(`kv.${ns}`, (tx) => {
      const raw = readRow(tx, ns, key);
      const current = raw === undefined ? undefined : decodeJson(ns, key, raw, schema);
      let next: T | undefined;
      try {
        next = edit(current);
      } catch (error) {
        callerError = error;
        hasCallerError = true;
        throw error;
      }
      if (next === undefined || next === current) return current;
      const valid = schema.parse(next);
      upsertRow(tx, ns, key, JSON.stringify(valid));
      return valid;
    });
  } catch (error) {
    if (hasCallerError) throw callerError;
    throw new StateUnavailable(statePathOf(root), error);
  }
}

const logRange = (scope: string) => {
  const encoded = scope.replaceAll("#", "%23");
  return { prefix: `${encoded}#`, upper: `${encoded}$` };
};
const logKey = (prefix: string, seq: number) => `${prefix}${String(seq).padStart(12, "0")}`;
const lastLogSeq = (db: PeDbConnection, ns: string, prefix: string, upper: string): number => {
  const last = db
    .select({ key: kv.key })
    .from(kv)
    .where(and(eq(kv.ns, ns), gte(kv.key, prefix), lt(kv.key, upper)))
    .orderBy(desc(kv.key))
    .limit(1)
    .get()?.key;
  if (!last) return 0;
  const parsed = Number.parseInt(last.slice(prefix.length), 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
};

export function readKvLog<T>(
  root: StateRoot | StateDirectory,
  ns: string,
  scope: string,
  schema: z.ZodType<T>,
): T[] {
  const db = openForRead(root);
  if (!db) return [];
  const { prefix, upper } = logRange(scope);
  let rows: { key: string; value: string }[];
  try {
    rows = db.db
      .select({ key: kv.key, value: kv.value })
      .from(kv)
      .where(and(eq(kv.ns, ns), gte(kv.key, prefix), lt(kv.key, upper)))
      .orderBy(kv.key)
      .all();
  } catch (error) {
    throw new StateUnavailable(statePathOf(root), error);
  }
  const values: T[] = [];
  for (const row of rows) {
    const decoded = decodeJson(ns, row.key, row.value, schema);
    if (decoded !== undefined) values.push(decoded);
  }
  return values;
}

export function appendKvLog<T>(
  root: StateRoot | StateDirectory,
  ns: string,
  scope: string,
  schema: z.ZodType<T>,
  build: (lastSeq: number) => { readonly seq?: number; readonly value: T },
): T {
  const db = openForWrite(root);
  const { prefix, upper } = logRange(scope);
  let callerError: unknown;
  let hasCallerError = false;
  try {
    return db.transaction(`kv.${ns}`, (tx) => {
      const last = lastLogSeq(tx, ns, prefix, upper);
      let built: { readonly seq?: number; readonly value: T };
      try {
        built = build(last);
      } catch (error) {
        callerError = error;
        hasCallerError = true;
        throw error;
      }
      const seq = built.seq ?? last + 1;
      const valid = schema.parse(built.value);
      upsertRow(tx, ns, logKey(prefix, seq), JSON.stringify(valid));
      return valid;
    });
  } catch (error) {
    if (hasCallerError) throw callerError;
    throw new StateUnavailable(statePathOf(root), error);
  }
}

export function kvLogBytes(root: StateRoot | StateDirectory, ns: string, scope: string): number {
  const db = openForRead(root);
  if (!db) return 0;
  const { prefix, upper } = logRange(scope);
  try {
    return (
      db.db
        .select({
          bytes: sql`coalesce(sum(length(cast(${kv.value} as blob)) + 1), 0)`.mapWith(
            decodeSafeInteger,
          ),
        })
        .from(kv)
        .where(and(eq(kv.ns, ns), gte(kv.key, prefix), lt(kv.key, upper)))
        .get()?.bytes ?? 0
    );
  } catch (error) {
    throw new StateUnavailable(statePathOf(root), error);
  }
}

export async function appendKvLogBounded(
  root: StateRoot | StateDirectory,
  ns: string,
  scope: string,
  lines: readonly string[],
  maxLines: number,
): Promise<void> {
  if (!lines.length) return;
  const db = openForWrite(root);
  const { prefix, upper } = logRange(scope);
  const kept = lines.slice(-maxLines);
  await db.write(`kv.${ns}`, (tx) => {
    let seq = lastLogSeq(tx, ns, prefix, upper);
    for (const line of kept) {
      seq += 1;
      upsertRow(tx, ns, logKey(prefix, seq), JSON.stringify(line));
    }
    if (seq > maxLines) {
      tx.delete(kv)
        .where(and(eq(kv.ns, ns), gte(kv.key, prefix), lte(kv.key, logKey(prefix, seq - maxLines))))
        .run();
    }
  });
}
