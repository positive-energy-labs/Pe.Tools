import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { and, eq, ne } from "drizzle-orm";
import { PeSqliteError, toPeSqliteError } from "./error.ts";
import { PE_DB_MIGRATIONS, PE_DB_TRIGGERS } from "./pe-db.migrations.ts";
import { kv, opAttempt } from "./pe-db.schema.ts";
import { applyEmbeddedMigrations } from "./migrate.ts";
import { openSqliteDatabase, type DrizzleDb, type OpenedSqliteDatabase } from "./open.ts";
import { yieldEventLoop } from "./yield.ts";

export type PeDbAdmission =
  | { readonly open: true }
  | { readonly open: false; readonly reason: string };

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

const writeFence = (path: string, record: { epoch: string } | { blocked: string }): void => {
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify({ version: 1, ...record }), { flag: "wx", flush: true });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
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
): PeDbAdmission {
  const closed = (reason: string): PeDbAdmission => ({
    open: false,
    reason: `Command admission is closed: ${reason} An operator must reset the discard fence at ${fencePath}.`,
  });
  let fence = readFence(fencePath);
  if (fence.kind === "missing") {
    const previous = migrated ? fence : readFence(`${path}.epoch`);
    // Preserve a legacy refusal outside the directory just as durably as a matching epoch.
    const record: Exclude<Fence, { kind: "missing" }> =
      previous.kind === "ok"
        ? previous
        : previous.kind === "unreadable"
          ? {
              kind: "unreadable",
              reason: `The previous discard fence was unreadable (${previous.reason}).`,
            }
          : !migrated
            ? { kind: "ok", epoch }
            : { kind: "unreadable", reason: "The discard fence was missing." };
    try {
      writeFence(
        fencePath,
        record.kind === "ok" ? { epoch: record.epoch } : { blocked: record.reason },
      );
    } catch (error) {
      return closed(String(error));
    }
    fence = record;
  }
  if (!migrated)
    syncTransaction(db, "fence-external", (tx) => {
      setMeta(tx, "fence_external", "1");
    });
  if (fence.kind === "unreadable") return closed(fence.reason);
  if (fence.epoch !== epoch)
    return closed("The database its fence names was replaced. Earlier commands may have run.");
  return admitted;
}

/** Open FULL/WAL authority, verify triggers, and open dead-incarnation dispatches for recovery. */
export function openPeDb(path: string): PeDb {
  const fencePath = peDbFencePath(path);
  const incarnation = randomUUID();
  let handle: OpenedSqliteDatabase | undefined;
  try {
    const opened = (handle = openSqliteDatabase({ path }));
    const { db, raw } = opened;
    applyEmbeddedMigrations(raw, PE_DB_MIGRATIONS, { expectedTriggers: PE_DB_TRIGGERS });
    const boot = syncTransaction(db, "boot", (tx) => {
      const existing = getMeta(tx, "epoch");
      const epoch = existing ?? randomUUID();
      if (!existing) setMeta(tx, "epoch", epoch);
      const migrated = getMeta(tx, "fence_external") !== null;
      tx.update(opAttempt)
        .set({ state: "open" })
        .where(and(eq(opAttempt.state, "dispatched"), ne(opAttempt.incarnation, incarnation)))
        .run();
      return { epoch, migrated };
    });
    // Commit the minted epoch before writing the external fence so a boot rollback never leaves
    // an orphan fence file that permanently locks out the next open.
    let admission = recoverFence(path, fencePath, db, boot.epoch, boot.migrated);
    // The external record is committed. A legacy sibling is only an upgrade input.
    if (admission.open) {
      try {
        rmSync(`${path}.epoch`, { force: true });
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
        });
        writeFence(fencePath, { epoch: boot.epoch });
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

export function closeSharedPeDb(path: string): void {
  const key = resolve(path);
  shared.get(key)?.close();
  shared.delete(key);
}

export function closeAllSharedPeDbs(): void {
  for (const path of shared.keys()) closeSharedPeDb(path);
}
