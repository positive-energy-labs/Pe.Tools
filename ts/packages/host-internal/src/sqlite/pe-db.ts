import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep, toNamespacedPath } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { and, eq, inArray, ne } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-sqlite";
import { PeSqliteError, toPeSqliteError } from "./error.ts";
import { PE_DB_MIGRATIONS, PE_DB_TRIGGERS } from "./pe-db.migrations.ts";
import { geometryChunk, kv, opAttempt, pendingGeometry } from "./pe-db.schema.ts";
import { applyEmbeddedMigrations, inspectSchemaFingerprint } from "./migrate.ts";
import { openSqliteDatabase, type DrizzleDb, type OpenedSqliteDatabase } from "./open.ts";
import { yieldEventLoop } from "./yield.ts";

export type PeDbAdmission =
  | { readonly open: true }
  | { readonly open: false; readonly reason: string };

export interface FenceFs {
  readonly writeFileSync: typeof writeFileSync;
  readonly renameSync: typeof renameSync;
  readonly rmSync: typeof rmSync;
  readonly openSync: typeof openSync;
  readonly fsyncSync: typeof fsyncSync;
  readonly closeSync: typeof closeSync;
}

export interface OpenPeDbOptions {
  readonly fenceFs?: FenceFs;
  readonly version?: () => string;
}

export interface PeDbReset {
  readonly atUtc: string;
  readonly why: "schema" | "fence";
  readonly version: string;
}

const defaultFenceFs: FenceFs = {
  writeFileSync,
  renameSync,
  rmSync,
  openSync,
  fsyncSync,
  closeSync,
};

type PeDbTransaction = Parameters<Parameters<DrizzleDb["transaction"]>[0]>[0];
export type PeDbConnection = DrizzleDb | PeDbTransaction;

export interface PeDb {
  readonly path: string;
  readonly fencePath: string;
  readonly epoch: string;
  readonly incarnation: string;
  readonly db: DrizzleDb;
  readonly raw: OpenedSqliteDatabase["raw"];
  admission(): PeDbAdmission;
  discardedAt(): string | null;
  reset(): PeDbReset | null;
  transaction<A>(label: string, fn: (tx: PeDbTransaction) => A): A;
  write<A>(label: string, fn: (tx: PeDbTransaction) => A): Promise<A>;
  close(): void;
}

export function peDbFencePath(path: string): string {
  const resolved = resolve(path);
  const dir = dirname(resolved);
  return join(dirname(dir), `${basename(dir)}.${basename(resolved)}.epoch`);
}

const readFenceEpoch = (path: string): string | null => {
  try {
    const row: unknown = JSON.parse(readFileSync(path, "utf8"));
    return row && typeof row === "object" && "epoch" in row && typeof row.epoch === "string"
      ? row.epoch
      : null;
  } catch {
    return null;
  }
};

const fsyncParentDir = (path: string, fsOps: FenceFs): void => {
  if (process.platform === "win32") return;
  const dirFd = fsOps.openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsOps.fsyncSync(dirFd);
  } finally {
    fsOps.closeSync(dirFd);
  }
};

const writeFence = (path: string, epoch: string, fsOps: FenceFs): void => {
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fsOps.writeFileSync(temp, JSON.stringify({ version: 1, epoch }), {
      flag: "wx",
      flush: true,
    });
    fsOps.renameSync(temp, path);
    fsyncParentDir(path, fsOps);
  } finally {
    try {
      fsOps.rmSync(temp, { force: true });
    } catch {}
  }
};

const getMeta = (db: PeDbConnection, key: string): string | null =>
  db
    .select({ value: kv.value })
    .from(kv)
    .where(and(eq(kv.ns, "meta"), eq(kv.key, key)))
    .limit(1)
    .get()?.value ?? null;

const setMeta = (db: PeDbConnection, key: string, value: string): void => {
  db.insert(kv)
    .values({ ns: "meta", key, value })
    .onConflictDoUpdate({ target: [kv.ns, kv.key], set: { value } })
    .run();
};

const deleteMeta = (db: PeDbConnection, key: string): void => {
  db.delete(kv)
    .where(and(eq(kv.ns, "meta"), eq(kv.key, key)))
    .run();
};

const recordReset = (
  db: PeDbConnection,
  why: PeDbReset["why"],
  version: OpenPeDbOptions["version"],
): PeDbReset => {
  const reset = { atUtc: new Date().toISOString(), why, version: version?.() ?? "unknown" };
  setMeta(db, "discarded_at", reset.atUtc);
  setMeta(db, "discarded_why", reset.why);
  setMeta(db, "discarded_by", reset.version);
  return reset;
};

const readReset = (db: PeDbConnection): PeDbReset | null => {
  const atUtc = getMeta(db, "discarded_at");
  const why = getMeta(db, "discarded_why");
  const version = getMeta(db, "discarded_by");
  return atUtc && version && (why === "schema" || why === "fence") ? { atUtc, why, version } : null;
};

const syncTransaction = <A>(db: DrizzleDb, label: string, fn: (tx: PeDbTransaction) => A): A => {
  try {
    let result!: A;
    db.transaction(
      (tx) => {
        result = fn(tx);
        if (result instanceof Promise) throw Error("A pe.db transaction must finish synchronously");
      },
      { behavior: "immediate" },
    );
    return result;
  } catch (error) {
    throw toPeSqliteError(`write:${label}`, error);
  }
};

const admitted = { open: true } as const;

function publishFence(peDb: {
  readonly path: string;
  readonly fencePath: string;
  readonly db: DrizzleDb;
  readonly epoch: string;
  readonly pending: boolean;
  readonly version: OpenPeDbOptions["version"];
  readonly fenceFs: FenceFs;
}): PeDbAdmission {
  const { path, fencePath, db, epoch } = peDb;
  const matches = readFenceEpoch(fencePath) === epoch;
  if (matches && !peDb.pending) return admitted;
  if (!peDb.pending || (!matches && existsSync(fencePath) && readReset(db) === null))
    warnFenceReset(
      path,
      syncTransaction(db, "fence-reset", (tx) => {
        setMeta(tx, "fence_pending", "1");
        return recordReset(tx, "fence", peDb.version);
      }),
    );
  try {
    writeFence(fencePath, epoch, peDb.fenceFs);
  } catch (error) {
    console.warn(`pe.db admits no commands: ${fencePath} could not be written. ${String(error)}`);
    return {
      open: false,
      reason: `Pe.Tools cannot save its safety record at ${fencePath}. The disk may be full or the folder may be read-only. Fix that, then choose Quit host in the tray and open Pe.Tools Tray again.`,
    };
  }
  syncTransaction(db, "fence-pending", (tx) => {
    deleteMeta(tx, "fence_pending");
  });
  return admitted;
}

const warnFenceReset = (path: string, reset: PeDbReset): void =>
  console.warn(
    `pe.db reset at ${reset.atUtc}: ${path} did not match the epoch file beside its folder, so commands first sent before then cannot be resent.`,
  );

function discardIncompatibleSchema(path: string, version: OpenPeDbOptions["version"]) {
  const raw = new DatabaseSync(toNamespacedPath(resolve(path)));
  let reset: PeDbReset | undefined;
  try {
    raw.exec(
      "PRAGMA foreign_keys=OFF; PRAGMA synchronous=FULL; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE",
    );
    if (inspectSchemaFingerprint(raw, PE_DB_MIGRATIONS).kind === "mismatch") {
      const objects = raw
        .prepare(
          "SELECT type, name FROM sqlite_master WHERE type IN ('view','table') AND name NOT GLOB 'sqlite_*' ORDER BY type DESC",
        )
        .all();
      for (const { type, name } of objects) {
        const quoted = String(name).replaceAll('"', '""');
        raw.exec(`DROP ${type === "view" ? "VIEW" : "TABLE"} IF EXISTS main."${quoted}"`);
      }
      applyEmbeddedMigrations(raw, PE_DB_MIGRATIONS, { expectedTriggers: PE_DB_TRIGGERS });
      const db = drizzle({ client: raw }) as DrizzleDb;
      setMeta(db, "epoch", randomUUID());
      reset = recordReset(db, "schema", version);
      setMeta(db, "fence_pending", "1");
    }
    raw.exec("COMMIT");
  } finally {
    raw.close();
  }
  if (reset)
    console.warn(
      `pe.db reset at ${reset.atUtc}: Pe.Tools ${reset.version} stores its tables differently, so saved Work and history in ${path} were dropped.`,
    );
}

export function openPeDb(path: string, options?: OpenPeDbOptions): PeDb {
  const fenceFs = options?.fenceFs ?? defaultFenceFs;
  const fencePath = peDbFencePath(path);
  const incarnation = randomUUID();
  let handle: OpenedSqliteDatabase | undefined;
  try {
    handle = openSqliteDatabase({ path });
    const compatiblePrefix = PE_DB_MIGRATIONS.slice(0, -1).some(
      (_, index) =>
        inspectSchemaFingerprint(handle!.raw, PE_DB_MIGRATIONS.slice(0, index + 1)).kind ===
        "current",
    );
    if (
      inspectSchemaFingerprint(handle.raw, PE_DB_MIGRATIONS).kind === "mismatch" &&
      !compatiblePrefix
    ) {
      handle.close();
      discardIncompatibleSchema(path, options?.version);
      handle = openSqliteDatabase({ path });
      if (inspectSchemaFingerprint(handle.raw, PE_DB_MIGRATIONS).kind !== "current")
        throw Error("pe.db changed during schema discard");
    }
    const opened = handle;
    const { db, raw } = opened;
    applyEmbeddedMigrations(raw, PE_DB_MIGRATIONS, { expectedTriggers: PE_DB_TRIGGERS });
    const boot = syncTransaction(db, "boot", (tx) => {
      tx.delete(geometryChunk)
        .where(
          inArray(geometryChunk.sha, tx.select({ sha: pendingGeometry.sha }).from(pendingGeometry)),
        )
        .run();
      const existing = getMeta(tx, "epoch");
      const epoch = existing ?? randomUUID();
      if (!existing) {
        setMeta(tx, "epoch", epoch);
        setMeta(tx, "fence_pending", "1");
      }
      tx.update(opAttempt)
        .set({ state: "open" })
        .where(and(eq(opAttempt.state, "dispatched"), ne(opAttempt.incarnation, incarnation)))
        .run();
      const crash = "Pe stopped before this run finished.";
      raw
        .prepare(
          "DELETE FROM machine WHERE kind = 'pod-job-lock' AND coalesce(json_extract(value_json, '$.incarnation'), '') <> ?",
        )
        .run(incarnation);
      raw
        .prepare(
          "UPDATE machine SET value_json = json_set(value_json, '$.last.status', 'failed', '$.last.error', ?), updated_ms = ? WHERE kind = 'pod-job' AND json_extract(value_json, '$.last.status') = 'running'",
        )
        .run(crash, Date.now());
      raw
        .prepare(
          "UPDATE run SET status = 'interrupted', receipt_json = json_set(receipt_json, '$.status', 'interrupted', '$.error', ?) WHERE status = 'running' AND id LIKE 'pod-job:%' AND coalesce(json_extract(receipt_json, '$.incarnation'), '') <> ?",
        )
        .run(crash, incarnation);
      return { epoch, pending: getMeta(tx, "fence_pending") !== null };
    });
    const admission = publishFence({
      path,
      fencePath,
      db,
      epoch: boot.epoch,
      pending: boot.pending,
      version: options?.version,
      fenceFs,
    });
    const transaction = <A>(label: string, fn: (tx: PeDbTransaction) => A) => {
      if (opened.isClosed)
        throw new PeSqliteError({
          operation: `write:${label}`,
          code: "SQLITE_CLOSED",
          constraint: null,
          message: `pe.db at ${path} is closed.`,
        });
      return syncTransaction(db, label, fn);
    };
    return {
      path,
      fencePath,
      epoch: boot.epoch,
      incarnation,
      raw,
      db,
      admission: () => admission,
      discardedAt: () => getMeta(db, "discarded_at"),
      reset: () => readReset(db),
      transaction,
      async write(label, fn) {
        try {
          return transaction(label, fn);
        } finally {
          await yieldEventLoop();
        }
      },
      close: opened.close,
    };
  } catch (error) {
    handle?.close();
    throw toPeSqliteError("open:pe.db", error);
  }
}

const shared = new Map<string, ReturnType<typeof openPeDb>>();
export function sharedPeDb(path: string, options?: OpenPeDbOptions): PeDb {
  const key = resolve(path);
  let db = shared.get(key);
  if (!db) {
    db = openPeDb(key, options);
    shared.set(key, db);
  }
  return db;
}

export function findOpenSharedPeDb(pathOrRoot: string): PeDb | undefined {
  const target = resolve(pathOrRoot);
  const exact = shared.get(target);
  if (exact) return exact;
  const prefix = target.endsWith(sep) ? target : `${target}${sep}`;
  const foldedPrefix = process.platform === "win32" ? prefix.toLowerCase() : prefix;
  for (const [key, db] of shared) {
    const candidate = process.platform === "win32" ? key.toLowerCase() : key;
    if (candidate.startsWith(foldedPrefix)) return db;
  }
  return undefined;
}

export function closeSharedPeDb(path: string): void {
  const key = resolve(path);
  shared.get(key)?.close();
  shared.delete(key);
}

export function closeAllSharedPeDbs(): void {
  for (const path of shared.keys()) closeSharedPeDb(path);
}
