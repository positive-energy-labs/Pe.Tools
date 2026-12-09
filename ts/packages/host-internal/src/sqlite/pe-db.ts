import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { PeSqliteError, toPeSqliteError } from "./error.ts";
import { PE_DB_MIGRATIONS, PE_DB_TRIGGERS } from "./pe-db.migrations.ts";
import { applyEmbeddedMigrations } from "./migrate.ts";
import { openSqliteDatabase, type OpenedSqliteDatabase } from "./open.ts";
import { yieldEventLoop } from "./yield.ts";

/**
 * Whether this `pe.db` may admit new commands. Closed when the external `pe.db.epoch` fence names a
 * different database than the one open (the one it named was discarded or replaced), or when the
 * fence cannot be read: nothing here can prove which commands already ran (ADR 0050, ADR 0065).
 */
export type PeDbAdmission =
  | { readonly open: true }
  | { readonly open: false; readonly reason: string };

export interface PeDb {
  readonly path: string;
  readonly fencePath: string;
  /** This database's identity, minted with it; the fence file names it while admission is open. */
  readonly epoch: string;
  /** This open's identity: attempts dispatched under another incarnation are open, never redelivered. */
  readonly incarnation: string;
  readonly raw: DatabaseSync;
  admission(): PeDbAdmission;
  /** When the operator last acknowledged a discard (ISO), or null: resent work older than it is refused. */
  discardedAt(): string | null;
  /** The operator's explicit recovery: the fence adopts this database and admission reopens. */
  resetDiscardFence(): void;
  /** One synchronous `BEGIN IMMEDIATE` transaction; for callers that cannot yield. */
  transaction<A>(label: string, fn: (raw: DatabaseSync) => A): A;
  /** One `BEGIN IMMEDIATE` transaction, then one event-loop turn before resolving. */
  write<A>(label: string, fn: (raw: DatabaseSync) => A): Promise<A>;
  close(): void;
}

const fenceSchemaVersion = 1;
type Fence =
  | { readonly kind: "missing" }
  | { readonly kind: "ok"; readonly epoch: string }
  | { readonly kind: "unreadable"; readonly reason: string };

const readFence = (path: string): Fence => {
  if (!existsSync(path)) return { kind: "missing" };
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      "epoch" in parsed &&
      typeof parsed.epoch === "string" &&
      parsed.epoch.length > 0
    )
      return { kind: "ok", epoch: parsed.epoch };
    return { kind: "unreadable", reason: "it names no database epoch" };
  } catch (error) {
    return { kind: "unreadable", reason: error instanceof Error ? error.message : String(error) };
  }
};

/** Written beside, never inside, `pe.db`: a temp file renamed over the fence. */
const writeFence = (path: string, epoch: string): void => {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(
    temp,
    `${JSON.stringify({ version: fenceSchemaVersion, epoch, at: new Date().toISOString() })}\n`,
    { flush: true },
  );
  try {
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
};

const META = "meta";
const getKv = (raw: DatabaseSync, ns: string, key: string): string | null => {
  const row = raw.prepare("SELECT value FROM kv WHERE ns = ? AND key = ?").get(ns, key) as
    | { readonly value: string }
    | undefined;
  return row?.value ?? null;
};
const setKv = (raw: DatabaseSync, ns: string, key: string, value: string): void => {
  raw
    .prepare(
      "INSERT INTO kv (ns, key, value) VALUES (?, ?, ?) ON CONFLICT (ns, key) DO UPDATE SET value = excluded.value",
    )
    .run(ns, key, value);
};

const syncTransaction = <A>(raw: DatabaseSync, label: string, fn: (raw: DatabaseSync) => A): A => {
  try {
    raw.exec("BEGIN IMMEDIATE");
  } catch (error) {
    throw toPeSqliteError(`write:${label}`, error);
  }
  try {
    const result = fn(raw);
    raw.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      raw.exec("ROLLBACK");
    } catch {
      // Preserve the primary failure.
    }
    throw toPeSqliteError(`write:${label}`, error);
  }
};

/**
 * Open the host's `pe.db` (WAL, `synchronous=FULL`, `foreign_keys=ON`, `busy_timeout=5000`), apply
 * its embedded migrations and verify its triggers, mint or read its epoch, check the external
 * `pe.db.epoch` fence, and mark every attempt a previous incarnation left `dispatched` as `open`.
 */
export function openPeDb(path: string): PeDb {
  const fencePath = `${path}.epoch`;
  const incarnation = randomUUID();
  // Synchronous on purpose: the journal, Work store and host facts open it on first use, outside
  // any fiber. The scoped `makeSqliteHandle` wraps these same two calls.
  let handle: OpenedSqliteDatabase | undefined;
  let epoch: string;
  try {
    handle = openSqliteDatabase({
      path,
      synchronous: "FULL",
      busyTimeoutMs: 5000,
      foreignKeys: true,
    });
    applyEmbeddedMigrations(handle.raw, PE_DB_MIGRATIONS, { expectedTriggers: PE_DB_TRIGGERS });
    const boot = handle.raw;
    epoch = syncTransaction(boot, "boot", () => {
      const existing = getKv(boot, META, "epoch");
      const minted = existing ?? randomUUID();
      if (!existing) setKv(boot, META, "epoch", minted);
      // ADR 0050: a prior incarnation's dispatched attempt has no answer this process will hear.
      boot
        .prepare(
          "UPDATE op_attempt SET state = 'open' WHERE state = 'dispatched' AND incarnation <> ?",
        )
        .run(incarnation);
      return minted;
    });
  } catch (error) {
    // A file that is not a database (or will not migrate) is left as it is, and nothing stays open.
    handle?.close();
    throw toPeSqliteError("open:pe.db", error);
  }
  const opened = handle;
  const raw = opened.raw;

  let admission: PeDbAdmission;
  const fence = readFence(fencePath);
  if (fence.kind === "missing") {
    // First open, or a lost fence beside an intact database: the database is the record.
    writeFence(fencePath, epoch);
    admission = { open: true };
  } else if (fence.kind === "unreadable")
    admission = {
      open: false,
      reason: `The pe.db discard fence (${fencePath}) cannot be read (${fence.reason}). Command admission stays closed until an operator resets it.`,
    };
  else if (fence.epoch !== epoch)
    admission = {
      open: false,
      reason: `pe.db at ${path} is not the database its discard fence names: the previous one was discarded, so earlier commands may have run. Command admission stays closed until an operator resets the fence.`,
    };
  else admission = { open: true };

  let closed = false;
  const ensureOpen = (operation: string) => {
    if (closed)
      throw new PeSqliteError({
        operation,
        code: "SQLITE_CLOSED",
        constraint: null,
        message: `pe.db at ${path} is closed.`,
      });
  };
  return {
    path,
    fencePath,
    epoch,
    incarnation,
    raw,
    admission: () => admission,
    discardedAt: () => getKv(raw, META, "discarded_at"),
    resetDiscardFence() {
      ensureOpen("resetDiscardFence");
      syncTransaction(raw, "reset-discard-fence", () =>
        setKv(raw, META, "discarded_at", new Date().toISOString()),
      );
      writeFence(fencePath, epoch);
      admission = { open: true };
    },
    transaction(label, fn) {
      ensureOpen(`write:${label}`);
      return syncTransaction(raw, label, fn);
    },
    async write(label, fn) {
      try {
        ensureOpen(`write:${label}`);
        return syncTransaction(raw, label, fn);
      } finally {
        await yieldEventLoop();
      }
    },
    close() {
      if (closed) return;
      closed = true;
      opened.close();
    },
  };
}

const shared = new Map<string, PeDb>();
/** The process's one handle per `pe.db` path: the host is that file's only writer. */
export function sharedPeDb(path: string): PeDb {
  let db = shared.get(path);
  if (!db) {
    db = openPeDb(path);
    shared.set(path, db);
  }
  return db;
}
/** Close and forget the shared handle for `path` (host shutdown, test teardown). */
export function closeSharedPeDb(path: string): void {
  shared.get(path)?.close();
  shared.delete(path);
}
/**
 * Close every shared handle (test teardown): Windows refuses to delete a directory whose `pe.db`
 * is still open (`EBUSY`), so a fixture that removes its temp root closes these first.
 */
export function closeAllSharedPeDbs(): void {
  for (const path of [...shared.keys()]) closeSharedPeDb(path);
}
