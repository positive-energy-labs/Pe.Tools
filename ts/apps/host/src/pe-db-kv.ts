import { isAbsolute, relative } from "node:path";
import { and, eq } from "drizzle-orm";
import { StateUnavailable } from "@pe/host-contracts/node/kinds";
import type { StateDirectory, StateRoot } from "@pe/host-contracts/storage-types";
import type { CoreDb } from "@pe/host-core/ports";
import { peDbSchema } from "@pe/host-internal/sqlite";
import type { z } from "zod";
import { authorityForState } from "./local/authority-db.ts";

const { activity, machine } = peDbSchema;
const warned = new Set<string>();
type Root = StateRoot | StateDirectory;
const wrap = <A>(root: Root, fn: () => A): A => {
  try {
    return fn();
  } catch (error) {
    if (error instanceof StateUnavailable) throw error;
    throw new StateUnavailable("machine" in root ? root.machine.state : root.state, error);
  }
};
export const readPeDb = <A>(root: Root, absent: A, query: (db: CoreDb) => A): A =>
  wrap(root, () => authorityForState(root, false)?.readSync(query) ?? absent);
export const writePeDb = <A>(root: Root, label: string, change: (db: CoreDb) => A): A =>
  wrap(root, () => authorityForState(root, true).txSync(label, change));

export function decodeJson<T>(ns: string, key: string, raw: string, schema: z.ZodType<T>) {
  try {
    return schema.parse(JSON.parse(raw));
  } catch (error) {
    const id = `${ns}/${key}`;
    if (!warned.has(id) && warned.add(id))
      console.warn(
        `Ignored saved state pe.db#${id}: ${String(error).replace(/\s+/g, " ").slice(0, 500)}`,
      );
    return undefined;
  }
}

const getRow = (db: CoreDb, kind: string, key: string) =>
  db
    .select({ v: machine.valueJson })
    .from(machine)
    .where(and(eq(machine.kind, kind), eq(machine.key, key)))
    .get()?.v;
const setRow = (db: CoreDb, kind: string, key: string, valueJson: string, updatedMs = Date.now()) =>
  db
    .insert(machine)
    .values({ kind, key, valueJson, updatedMs })
    .onConflictDoUpdate({ target: [machine.kind, machine.key], set: { valueJson, updatedMs } })
    .run();

export function stateScopeKey(root: Root): string {
  if (!("path" in root)) return "root";
  const rel = relative(root.machine.state, root.path).replaceAll("\\", "/");
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : "root";
}

export const readKvJson = <T>(root: Root, ns: string, key: string, schema: z.ZodType<T>) => {
  const raw = readPeDb(root, undefined, (db) => getRow(db, ns, key));
  return raw === undefined ? undefined : decodeJson(ns, key, raw, schema);
};

export const writeKvJson = <T>(
  root: Root,
  ns: string,
  key: string,
  value: T,
  schema?: z.ZodType<T>,
): T => {
  const valid = schema ? schema.parse(value) : value;
  writePeDb(root, `machine.${ns}`, (db) => setRow(db, ns, key, JSON.stringify(valid)));
  return valid;
};

export function updateKvJson<T>(
  root: Root,
  ns: string,
  key: string,
  schema: z.ZodType<T>,
  edit: (current: T | undefined) => T | undefined,
): T | undefined {
  let caught: [unknown] | undefined;
  const out = writePeDb(root, `machine.${ns}`, (tx) => {
    const raw = getRow(tx, ns, key);
    const current = raw === undefined ? undefined : decodeJson(ns, key, raw, schema);
    try {
      const next = edit(current);
      if (next === undefined || next === current) return current;
      const valid = schema.parse(next);
      setRow(tx, ns, key, JSON.stringify(valid));
      return valid;
    } catch (error) {
      caught = [error];
      return current;
    }
  });
  if (caught) throw caught[0];
  return out;
}

export const readKvLog = <T>(root: Root, ns: string, scope: string, schema: z.ZodType<T>): T[] =>
  readPeDb(root, [], (db) =>
    db
      .select({ k: activity.entryKey, v: activity.payloadJson })
      .from(activity)
      .where(eq(activity.source, `${ns}:${scope}`))
      .orderBy(activity.seq)
      .all()
      .flatMap(({ k, v }) => {
        const p = decodeJson(ns, k, v, schema);
        return p === undefined ? [] : [p];
      }),
  );

export const appendKvLog = <T>(
  root: Root,
  ns: string,
  scope: string,
  schema: z.ZodType<T>,
  build: (lastSeq: number) => { readonly seq?: number; readonly value: T },
): T =>
  writePeDb(root, `activity.${ns}`, (tx) => {
    const valid = schema.parse(build(0).value);
    const now = Date.now();
    const row = {
      source: `${ns}:${scope}`,
      entryKey: `${now}:${Math.random().toString(36).slice(2, 10)}`,
      atMs: now,
      throughMs: now,
      payloadJson: JSON.stringify(valid),
    };
    tx.insert(activity).values(row).run();
    return valid;
  });
