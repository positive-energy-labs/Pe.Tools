/**
 * Typed JSON and log state stored in `pe.db` `kv` (`WITHOUT ROWID`, primary key `(ns, key)`).
 * Shares the host's one `sharedPeDb` handle under `<state>/host/<serviceName>/pe.db`, falling
 * back to `<state>/pe.db` for standalone synthetic `StateRoot` fixtures.
 */
import { isAbsolute, relative } from "node:path";
import { and, desc, eq, gte, lt, sql } from "drizzle-orm";
import { StateUnavailable } from "@pe/host-contracts/node/kinds";
import type { StateDirectory, StateRoot } from "@pe/host-contracts/storage-types";
import type { CoreDb } from "@pe/host-core/ports";
import { decodeSafeInteger, peDbSchema } from "@pe/host-internal/sqlite";
import type { z } from "zod";
import { authorityForState } from "./local/authority-db.ts";

const { kv } = peDbSchema;
const warned = new Set<string>();

type Root = StateRoot | StateDirectory;

const unavailable = (root: Root, error: unknown) =>
  new StateUnavailable("machine" in root ? root.machine.state : root.state, error);

function read<A>(root: Root, absent: A, query: (db: CoreDb) => A): A {
  try {
    const db = authorityForState(root, false);
    return db ? db.readSync(query) : absent;
  } catch (error) {
    throw unavailable(root, error);
  }
}
// A caller may refuse an edit inside the transaction. Preserve its exception after rollback.
class EditRefused extends Error {}
function fromCaller<A>(run: () => A): A {
  try {
    return run();
  } catch (cause) {
    throw new EditRefused("KV edit refused", { cause });
  }
}
function write<A>(root: Root, ns: string, change: (db: CoreDb) => A): A {
  try {
    return authorityForState(root, true).txSync(`kv.${ns}`, change);
  } catch (error) {
    if (error instanceof EditRefused) throw error.cause;
    throw unavailable(root, error);
  }
}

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

const readRow = (db: CoreDb, ns: string, key: string): string | undefined =>
  db
    .select({ value: kv.value })
    .from(kv)
    .where(and(eq(kv.ns, ns), eq(kv.key, key)))
    .limit(1)
    .get()?.value;

const upsertRow = (db: CoreDb, ns: string, key: string, value: string): void => {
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
  const raw = read(root, undefined, (db) => readRow(db, ns, key));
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
  write(root, ns, (db) => upsertRow(db, ns, key, serialized));
  return valid;
}

export function updateKvJson<T>(
  root: StateRoot | StateDirectory,
  ns: string,
  key: string,
  schema: z.ZodType<T>,
  edit: (current: T | undefined) => T | undefined,
): T | undefined {
  return write(root, ns, (tx) => {
    const raw = readRow(tx, ns, key);
    const current = raw === undefined ? undefined : decodeJson(ns, key, raw, schema);
    const next = fromCaller(() => edit(current));
    if (next === undefined || next === current) return current;
    const valid = schema.parse(next);
    upsertRow(tx, ns, key, JSON.stringify(valid));
    return valid;
  });
}

const logRange = (scope: string) => {
  const encoded = scope.replaceAll("#", "%23");
  return { prefix: `${encoded}#`, upper: `${encoded}$` };
};
const logKey = (prefix: string, seq: number) => `${prefix}${String(seq).padStart(12, "0")}`;
const lastLogSeq = (db: CoreDb, ns: string, prefix: string, upper: string): number => {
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
  const { prefix, upper } = logRange(scope);
  const rows = read(root, [], (db) =>
    db
      .select({ key: kv.key, value: kv.value })
      .from(kv)
      .where(and(eq(kv.ns, ns), gte(kv.key, prefix), lt(kv.key, upper)))
      .orderBy(kv.key)
      .all(),
  );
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
  const { prefix, upper } = logRange(scope);
  return write(root, ns, (tx) => {
    const last = lastLogSeq(tx, ns, prefix, upper);
    const built = fromCaller(() => build(last));
    const seq = built.seq ?? last + 1;
    const valid = schema.parse(built.value);
    upsertRow(tx, ns, logKey(prefix, seq), JSON.stringify(valid));
    return valid;
  });
}

export function kvLogBytes(root: StateRoot | StateDirectory, ns: string, scope: string): number {
  const { prefix, upper } = logRange(scope);
  return read(
    root,
    0,
    (db) =>
      db
        .select({
          bytes: sql`coalesce(sum(length(cast(${kv.value} as blob)) + 1), 0)`.mapWith(
            decodeSafeInteger,
          ),
        })
        .from(kv)
        .where(and(eq(kv.ns, ns), gte(kv.key, prefix), lt(kv.key, upper)))
        .get()?.bytes ?? 0,
  );
}
