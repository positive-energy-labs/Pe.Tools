import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep, toNamespacedPath } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { and, eq, ne } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-sqlite";
import { PeSqliteError, toPeSqliteError } from "./error.ts";
import {
  assertNoRetiredDevMigrations,
  PE_DB_MIGRATIONS,
  PE_DB_TRIGGERS,
} from "./pe-db.migrations.ts";
import { kv, opAttempt } from "./pe-db.schema.ts";
import { applyEmbeddedMigrations } from "./migrate.ts";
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
  /** Attempts dispatched under another incarnation are open, never redelivered. */
  readonly incarnation: string;
  readonly db: DrizzleDb;
  /** SQLite status and diagnostic pragmas. Data queries use `db`. */
  readonly raw: OpenedSqliteDatabase["raw"];
  admission(): PeDbAdmission;
  /** A resend older than this explicit operator acknowledgment is refused. */
  discardedAt(): string | null;
  resetDiscardFence(): void;
  transaction<A>(label: string, fn: (tx: PeDbTransaction) => A): A;
  write<A>(label: string, fn: (tx: PeDbTransaction) => A): Promise<A>;
  close(): void;
}

/** Sibling of the directory containing pe.db, keyed by directory and database filename. */
export function peDbFencePath(path: string): string {
  const resolved = resolve(path);
  const dir = dirname(resolved);
  return join(dirname(dir), `${basename(dir)}.${basename(resolved)}.epoch`);
}

type Fence =
  | { readonly kind: "missing" }
  | { readonly kind: "ok"; readonly epoch: string }
  | { readonly kind: "unreadable"; readonly reason: string };

const readFence = (path: string): Fence => {
  try {
    const row: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (row && typeof row === "object" && "version" in row && row.version === 1) {
      if ("epoch" in row && typeof row.epoch === "string" && row.epoch.length)
        return { kind: "ok", epoch: row.epoch };
      if ("blocked" in row && typeof row.blocked === "string")
        return { kind: "unreadable", reason: row.blocked };
    }
    return { kind: "unreadable", reason: "invalid epoch record" };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
      return { kind: "missing" };
    return { kind: "unreadable", reason: String(error) };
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

const writeFence = (
  path: string,
  record: { epoch: string } | { blocked: string },
  fsOps: FenceFs = defaultFenceFs,
): void => {
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fsOps.writeFileSync(temp, JSON.stringify({ version: 1, ...record }), {
      flag: "wx",
      flush: true,
    });
    fsOps.renameSync(temp, path);
    fsyncParentDir(path, fsOps);
  } finally {
    try {
      fsOps.rmSync(temp, { force: true });
    } catch {
      /* Preserve the primary write or rename failure. */
    }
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

function recoverFence(
  path: string,
  fencePath: string,
  db: DrizzleDb,
  epoch: string,
  migrated: boolean,
  fencePending: boolean,
  fsOps: FenceFs,
): PeDbAdmission {
  const closed = (reason: string): PeDbAdmission => ({
    open: false,
    reason: `Command admission is closed: ${reason} An operator must reset the discard fence at ${fencePath}.`,
  });
  let fence = readFence(fencePath);
  let wroteFence = false;
  if (fence.kind === "missing") {
    let record: Exclude<Fence, { kind: "missing" }>;
    if (fencePending) {
      // First boot (or retry after a transient fence write failure before any command could run).
      record = { kind: "ok", epoch };
    } else {
      const previous = migrated ? fence : readFence(`${path}.epoch`);
      // Preserve a legacy refusal outside the directory just as durably as a matching epoch.
      // An existing un-migrated DB whose external AND legacy fences are both missing refuses (P30r).
      record =
        previous.kind === "ok"
          ? previous
          : previous.kind === "unreadable"
            ? {
                kind: "unreadable",
                reason: `The previous discard fence was unreadable (${previous.reason}).`,
              }
            : { kind: "unreadable", reason: "The discard fence was missing." };
    }
    try {
      writeFence(
        fencePath,
        record.kind === "ok" ? { epoch: record.epoch } : { blocked: record.reason },
        fsOps,
      );
    } catch (error) {
      // Leave fence_pending intact on a transient first-boot write failure so a later open can
      // complete initialization once the parent directory is writable, while failing closed now.
      return closed(String(error));
    }
    fence = record;
    wroteFence = true;
  }
  if (fence.kind === "unreadable") {
    if (!migrated && wroteFence)
      syncTransaction(db, "fence-external", (tx) => {
        setMeta(tx, "fence_external", "1");
      });
    return closed(fence.reason);
  }
  if (fence.epoch !== epoch)
    return closed("The database its fence names was replaced. Earlier commands may have run.");
  // If a prior boot renamed the fence file before its parent-dir fsync failed, fence_pending
  // (or !migrated) is still set: re-run the parent-dir fsync on THIS open before clearing it.
  if (!wroteFence && (!migrated || fencePending)) {
    try {
      fsyncParentDir(fencePath, fsOps);
    } catch (error) {
      return closed(String(error));
    }
  }
  if (!migrated || fencePending)
    syncTransaction(db, "fence-external", (tx) => {
      setMeta(tx, "fence_external", "1");
      if (fencePending) deleteMeta(tx, "fence_pending");
    });
  return admitted;
}

/** Open FULL/WAL authority, verify triggers, and open dead-incarnation dispatches for recovery. */
export function openPeDb(path: string, options?: OpenPeDbOptions): PeDb {
  const fenceFs = options?.fenceFs ?? defaultFenceFs;
  const fencePath = peDbFencePath(path);
  const incarnation = randomUUID();
  let handle: OpenedSqliteDatabase | undefined;
  try {
    const opened = (handle = openSqliteDatabase({ path }));
    const { db, raw } = opened;
    assertNoRetiredDevMigrations(raw, path, fencePath);
    applyEmbeddedMigrations(raw, PE_DB_MIGRATIONS, { expectedTriggers: PE_DB_TRIGGERS });
    const boot = syncTransaction(db, "boot", (tx) => {
      const existing = getMeta(tx, "epoch");
      const epoch = existing ?? randomUUID();
      if (!existing) {
        setMeta(tx, "epoch", epoch);
        setMeta(tx, "fence_pending", "1");
      }
      const migrated = getMeta(tx, "fence_external") !== null;
      const fencePending = !existing || getMeta(tx, "fence_pending") !== null;
      tx.update(opAttempt)
        .set({ state: "open" })
        .where(and(eq(opAttempt.state, "dispatched"), ne(opAttempt.incarnation, incarnation)))
        .run();
      return { epoch, migrated, fencePending };
    });
    // Commit the minted epoch before writing the external fence so a boot rollback never leaves
    // an orphan fence file that permanently locks out the next open.
    let admission = recoverFence(
      path,
      fencePath,
      db,
      boot.epoch,
      boot.migrated,
      boot.fencePending,
      fenceFs,
    );
    // The external record is committed. A legacy sibling is only an upgrade input.
    if (admission.open) {
      try {
        fenceFs.rmSync(`${path}.epoch`, { force: true });
      } catch {
        /* The external fence already owns admission. */
      }
    }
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
      resetDiscardFence() {
        transaction("reset-discard-fence", (tx) => {
          setMeta(tx, "discarded_at", new Date().toISOString());
          setMeta(tx, "fence_external", "1");
          deleteMeta(tx, "fence_pending");
        });
        writeFence(fencePath, { epoch: boot.epoch }, fenceFs);
        admission = admitted;
      },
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

export interface OfflineFenceResetResult {
  readonly epoch: string;
  readonly discardedAt: string;
  readonly fencePath: string;
}

/**
 * Offline operator reset door (P31). Acquires an immediate SQLite WAL/SHM exclusive lock
 * (`PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE`) without running
 * `openPeDb`'s incarnation sweep, so a live host's `dispatched` attempts are never altered and
 * any open connection immediately refuses the reset.
 */
export function resetPeDbDiscardFenceOffline(
  path: string,
  options?: OpenPeDbOptions,
): OfflineFenceResetResult {
  const fenceFs = options?.fenceFs ?? defaultFenceFs;
  const resolved = resolve(path);
  const fencePath = peDbFencePath(resolved);
  const raw = new DatabaseSync(toNamespacedPath(resolved));
  let inTx = false;
  try {
    raw.exec("PRAGMA busy_timeout = 0;");
    raw.exec("PRAGMA synchronous = FULL;");
    raw.exec("PRAGMA locking_mode = EXCLUSIVE;");
    try {
      raw.exec("BEGIN EXCLUSIVE;");
      inTx = true;
    } catch (error) {
      const sqlError = toPeSqliteError("reset-fence:lock", error);
      if (
        sqlError.code === "SQLITE_BUSY" ||
        sqlError.code === "ERR_SQLITE_ERROR" ||
        /database is locked|SQLITE_BUSY/i.test(sqlError.message)
      ) {
        throw new PeSqliteError({
          operation: "reset-fence:lock",
          code: "SQLITE_BUSY",
          constraint: null,
          message: `Cannot reset discard fence while another process has ${resolved} open. Stop the host first.`,
          cause: error,
        });
      }
      throw sqlError;
    }

    const db = drizzle({ client: raw }) as DrizzleDb;
    const epoch = getMeta(db, "epoch");
    if (!epoch) {
      throw new Error(`Database ${resolved} has no pe.db epoch metadata; cannot reset fence.`);
    }
    const migrated = getMeta(db, "fence_external") !== null;
    const fencePending = getMeta(db, "fence_pending") !== null;
    const fence = readFence(fencePath);
    const legacy = !migrated && fence.kind === "missing" ? readFence(`${resolved}.epoch`) : null;

    const alreadyOpen =
      (fence.kind === "ok" && fence.epoch === epoch) ||
      (fence.kind === "missing" &&
        (fencePending || (legacy !== null && legacy.kind === "ok" && legacy.epoch === epoch)));
    if (alreadyOpen) {
      throw new Error("This database already admits commands");
    }

    const discardedAt = new Date().toISOString();
    setMeta(db, "discarded_at", discardedAt);
    setMeta(db, "fence_external", "1");
    if (fencePending) deleteMeta(db, "fence_pending");
    raw.exec("COMMIT;");
    inTx = false;

    writeFence(fencePath, { epoch }, fenceFs);
    try {
      fenceFs.rmSync(`${resolved}.epoch`, { force: true });
    } catch {
      /* External fence already committed. */
    }
    return { epoch, discardedAt, fencePath };
  } catch (error) {
    if (inTx) {
      try {
        raw.exec("ROLLBACK;");
      } catch {
        /* Preserve the primary error. */
      }
    }
    throw error;
  } finally {
    raw.close();
  }
}

const shared = new Map<string, ReturnType<typeof openPeDb>>();
/** The process's one handle per database path. */
export function sharedPeDb(path: string): PeDb {
  const key = resolve(path);
  let db = shared.get(key);
  if (!db) {
    db = openPeDb(key);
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
