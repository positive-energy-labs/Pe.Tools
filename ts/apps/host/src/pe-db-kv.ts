import { and, eq } from "drizzle-orm";
import { StateUnavailable } from "@pe/host-contracts/node/kinds";
import type { StateDirectory, StateRoot } from "@pe/host-contracts/storage-types";
import type { CoreDb } from "@pe/host-core/ports";
import { peDbSchema } from "@pe/host-internal/sqlite";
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
