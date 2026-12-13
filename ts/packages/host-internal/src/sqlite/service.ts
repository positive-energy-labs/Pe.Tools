import { toNamespacedPath } from "node:path";
import { Worker } from "node:worker_threads";
export interface SqliteCheckpointResult {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
}

export interface AsyncWalCheckpointer {
  readonly checkpoint: () => Promise<SqliteCheckpointResult>;
  readonly close: () => Promise<void>;
}

const PASSIVE_CHECKPOINT_WORKER_SOURCE = `
import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
const raw = new DatabaseSync(workerData.dbPath);
raw.exec("PRAGMA busy_timeout = 1000;");
const stmt = raw.prepare("PRAGMA wal_checkpoint(PASSIVE)");
parentPort.on("message", (msg) => {
  if (msg === "close") {
    try { raw.close(); } catch {}
    parentPort.close();
    return;
  }
  try {
    const row = stmt.get();
    parentPort.postMessage({
      ok: true,
      busy: Number(row?.busy ?? 0),
      log: Number(row?.log ?? 0),
      checkpointed: Number(row?.checkpointed ?? 0),
    });
  } catch (error) {
    parentPort.postMessage({ ok: false, error: String(error) });
  }
});
`;

/**
 * Lazy off-thread `PRAGMA wal_checkpoint(PASSIVE)` worker so WAL fsync never blocks Node's event loop.
 * Spawns on first checkpoint and closes its SQLite handle cleanly on `close()`.
 */
export function createAsyncWalCheckpointer(dbPath: string): AsyncWalCheckpointer {
  let worker: Worker | null = null;
  let inFlight: Promise<SqliteCheckpointResult> | null = null;
  let closed = false;

  const ensureWorker = (): Worker => {
    if (worker) return worker;
    const spawned = new Worker(PASSIVE_CHECKPOINT_WORKER_SOURCE, {
      eval: true,
      workerData: { dbPath: toNamespacedPath(dbPath) },
    });
    spawned.unref();
    spawned.once("exit", () => {
      if (worker === spawned) worker = null;
    });
    worker = spawned;
    return spawned;
  };

  const checkpoint = (): Promise<SqliteCheckpointResult> => {
    if (closed) return Promise.resolve({ busy: 0, log: 0, checkpointed: 0 });
    if (inFlight) return inFlight;
    const run = new Promise<SqliteCheckpointResult>((resolve, reject) => {
      const target = ensureWorker();
      const onMessage = (msg: {
        readonly ok?: boolean;
        readonly busy?: number;
        readonly log?: number;
        readonly checkpointed?: number;
        readonly error?: string;
      }) => {
        cleanup();
        if (msg?.ok) {
          resolve({
            busy: Number(msg.busy ?? 0),
            log: Number(msg.log ?? 0),
            checkpointed: Number(msg.checkpointed ?? 0),
          });
        } else {
          reject(Error(msg?.error ?? "WAL checkpoint worker failed"));
        }
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const onExit = (code: number) => {
        cleanup();
        reject(Error(`WAL checkpoint worker exited (${code})`));
      };
      const cleanup = () => {
        target.off("message", onMessage);
        target.off("error", onError);
        target.off("exit", onExit);
        target.unref();
      };
      target.ref();
      target.once("message", onMessage);
      target.once("error", onError);
      target.once("exit", onExit);
      target.postMessage("checkpoint");
    }).finally(() => {
      inFlight = null;
    });
    inFlight = run;
    return run;
  };

  const close = async (): Promise<void> => {
    closed = true;
    const pending = inFlight;
    if (pending) {
      await pending.catch(() => {});
    }
    const target = worker;
    worker = null;
    if (!target) return;
    await new Promise<void>((resolve) => {
      target.ref();
      const timer = setTimeout(() => {
        void target.terminate().finally(() => resolve());
      }, 2000);
      target.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        target.postMessage("close");
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  };

  return { checkpoint, close };
}
