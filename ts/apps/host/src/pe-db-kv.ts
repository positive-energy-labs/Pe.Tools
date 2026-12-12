/**
 * Typed JSON and log state stored in `pe.db` `kv` (`WITHOUT ROWID`, primary key `(ns, key)`).
 * Shares the host's one `sharedPeDb` handle under `<state>/host/<serviceName>/pe.db`, falling
 * back to `<state>/pe.db` for standalone synthetic `StateRoot` fixtures.
 *
 * One-time upgrade migration: when a `kv` row/log is absent and has no `kv-migrated` marker, an
 * existing legacy disk file at its exact pre-fold path is imported once in a single transaction
 * (`onConflictDoNothing`), never clobbering existing `kv` rows and never re-importing after writes
 * or deletes.
 */
import { existsSync, readFileSync } from "node:fs";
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
import { z } from "zod";
import { desktopPeDbPath, resolveDesktopHostConfig } from "./desktop-config.ts";

const { kv } = peDbSchema;
const MIGRATED_NS = "kv-migrated";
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

const markerOf = (ns: string, key: string) => `${ns}/${key}`;
const isMigrated = (db: PeDbConnection, marker: string) =>
  readRow(db, MIGRATED_NS, marker) !== undefined;
const markMigrated = (db: PeDbConnection, marker: string) =>
  upsertRow(db, MIGRATED_NS, marker, "1");

type LegacyRead =
  | { readonly kind: "ok"; readonly text: string }
  | { readonly kind: "missing" }
  | { readonly kind: "unreadable" };

const readLegacyFile = (legacyPath: string): LegacyRead => {
  try {
    return { kind: "ok", text: readFileSync(legacyPath, "utf8") };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    warnInvalid("legacy-file", legacyPath, error);
    return { kind: "unreadable" };
  }
};

function ensureJsonMigrated<T>(
  root: StateRoot | StateDirectory,
  ns: string,
  key: string,
  schema: z.ZodType<T>,
  legacyPath?: string,
): void {
  if (!legacyPath) return;
  const marker = markerOf(ns, key);
  const existing = openForRead(root);
  if (existing) {
    try {
      if (readRow(existing.db, ns, key) !== undefined || isMigrated(existing.db, marker)) return;
    } catch (error) {
      throw new StateUnavailable(statePathOf(root), error);
    }
  }
  if (!existsSync(legacyPath)) return;
  const legacy = readLegacyFile(legacyPath);
  if (legacy.kind !== "ok") return;
  const parsed = decodeJson(ns, key, legacy.text, schema);
  const db = openForWrite(root);
  try {
    db.transaction(`kv.migrate.${ns}`, (tx) => {
      if (isMigrated(tx, marker)) return;
      if (parsed !== undefined && readRow(tx, ns, key) === undefined) {
        upsertRow(tx, ns, key, JSON.stringify(parsed));
      }
      markMigrated(tx, marker);
    });
  } catch (error) {
    throw new StateUnavailable(statePathOf(root), error);
  }
}

/** One-time migration of a legacy `Record<string, T>` JSON file into per-key `kv` rows. */
export function migrateKvRecord<T>(
  root: StateRoot | StateDirectory,
  ns: string,
  markerScope: string,
  legacyPath: string,
  valueSchema: z.ZodType<T>,
): void {
  const marker = markerOf(ns, markerScope);
  const existing = openForRead(root);
  if (existing) {
    try {
      if (isMigrated(existing.db, marker)) return;
    } catch (error) {
      throw new StateUnavailable(statePathOf(root), error);
    }
  }
  if (!existsSync(legacyPath)) return;
  const legacy = readLegacyFile(legacyPath);
  if (legacy.kind !== "ok") return;
  const parsed = decodeJson(ns, markerScope, legacy.text, z.record(z.string(), valueSchema));
  const db = openForWrite(root);
  try {
    db.transaction(`kv.migrate.${ns}`, (tx) => {
      if (isMigrated(tx, marker)) return;
      if (parsed !== undefined) {
        for (const [entryKey, entryValue] of Object.entries(parsed)) {
          tx.insert(kv)
            .values({ ns, key: entryKey, value: JSON.stringify(entryValue) })
            .onConflictDoNothing({ target: [kv.ns, kv.key] })
            .run();
        }
      }
      markMigrated(tx, marker);
    });
  } catch (error) {
    throw new StateUnavailable(statePathOf(root), error);
  }
}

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
  legacyPath?: string,
): T | undefined {
  ensureJsonMigrated(root, ns, key, schema, legacyPath);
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
    db.transaction(`kv.${ns}`, (tx) => {
      upsertRow(tx, ns, key, serialized);
      markMigrated(tx, markerOf(ns, key));
    });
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
  legacyPath?: string,
): T | undefined {
  ensureJsonMigrated(root, ns, key, schema, legacyPath);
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
      markMigrated(tx, markerOf(ns, key));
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

export interface LegacyLogMigration<T> {
  readonly legacyPath?: string;
  readonly seqOf?: (row: T) => number;
  readonly maxLines?: number;
}

function ensureLogMigrated<T>(
  root: StateRoot | StateDirectory,
  ns: string,
  scope: string,
  schema: z.ZodType<T>,
  migration?: LegacyLogMigration<T>,
): void {
  const legacyPath = migration?.legacyPath;
  if (!legacyPath) return;
  const marker = markerOf(ns, scope);
  const { prefix, upper } = logRange(scope);
  const existing = openForRead(root);
  if (existing) {
    try {
      if (isMigrated(existing.db, marker) || lastLogSeq(existing.db, ns, prefix, upper) > 0) return;
    } catch (error) {
      throw new StateUnavailable(statePathOf(root), error);
    }
  }
  if (!existsSync(legacyPath)) return;
  const legacy = readLegacyFile(legacyPath);
  if (legacy.kind !== "ok") return;
  const decoded: T[] = [];
  for (const [index, rawLine] of legacy.text.split(/\r?\n/).entries()) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const parsed = decodeJson(ns, `${scope}:legacy:${index + 1}`, trimmed, schema);
    if (parsed !== undefined) decoded.push(parsed);
  }
  const rows = migration.maxLines ? decoded.slice(-migration.maxLines) : decoded;
  const db = openForWrite(root);
  try {
    db.transaction(`kv.migrate.${ns}`, (tx) => {
      if (isMigrated(tx, marker) || lastLogSeq(tx, ns, prefix, upper) > 0) {
        markMigrated(tx, marker);
        return;
      }
      let nextSeq = 0;
      for (const row of rows) {
        const candidate = migration.seqOf?.(row);
        const seq =
          candidate !== undefined && Number.isSafeInteger(candidate) && candidate > 0
            ? candidate
            : nextSeq + 1;
        nextSeq = Math.max(nextSeq, seq);
        tx.insert(kv)
          .values({ ns, key: logKey(prefix, seq), value: JSON.stringify(row) })
          .onConflictDoNothing({ target: [kv.ns, kv.key] })
          .run();
      }
      markMigrated(tx, marker);
    });
  } catch (error) {
    throw new StateUnavailable(statePathOf(root), error);
  }
}

export function readKvLog<T>(
  root: StateRoot | StateDirectory,
  ns: string,
  scope: string,
  schema: z.ZodType<T>,
  migration?: LegacyLogMigration<T>,
): T[] {
  ensureLogMigrated(root, ns, scope, schema, migration);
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
  migration?: LegacyLogMigration<T>,
): T {
  ensureLogMigrated(root, ns, scope, schema, migration);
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
      markMigrated(tx, markerOf(ns, scope));
      return valid;
    });
  } catch (error) {
    if (hasCallerError) throw callerError;
    throw new StateUnavailable(statePathOf(root), error);
  }
}

export function kvLogBytes<T>(
  root: StateRoot | StateDirectory,
  ns: string,
  scope: string,
  schema?: z.ZodType<T>,
  migration?: LegacyLogMigration<T>,
): number {
  if (schema && migration?.legacyPath) ensureLogMigrated(root, ns, scope, schema, migration);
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

const stringSchema = z.string();

export function migrateKvLogBounded(
  root: StateRoot | StateDirectory,
  ns: string,
  scope: string,
  legacyPath: string,
  maxLines: number,
): void {
  ensureLogMigrated(root, ns, scope, stringSchema, { legacyPath, maxLines });
}

export async function appendKvLogBounded(
  root: StateRoot | StateDirectory,
  ns: string,
  scope: string,
  lines: readonly string[],
  maxLines: number,
  legacyPath?: string,
): Promise<void> {
  if (legacyPath) ensureLogMigrated(root, ns, scope, stringSchema, { legacyPath, maxLines });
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
    markMigrated(tx, markerOf(ns, scope));
  });
}
