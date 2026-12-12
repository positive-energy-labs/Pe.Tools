import type { StateDirectory, StateRoot, StoredLog } from "@pe/host-contracts/storage-types";
import { join } from "node:path";
import { getSystemErrorMap } from "node:util";
import { appendKvLogBounded, migrateKvLogBounded } from "./pe-db-kv.ts";

const POD_DISCOVERY_LOG_NS = "pod-discovery-log";
const packageScanLogLineLimit = 1_000;
type PackageScanLogTarget = { readonly root: StateRoot | StateDirectory };
export const packageScanLog = {
  in: (root: StateRoot | StateDirectory): PackageScanLogTarget => ({ root }),
};
let scanLog = (_message: string) => {};
export const logPackageDiscovery = (message: string) => scanLog(message);

type Operation = "root-check" | "list-children" | "read-manifest" | "read-member";
const operations = new WeakMap<AbortSignal, Operation>();
const errnoCodes = new Set(Array.from(getSystemErrorMap().values(), ([code]) => code));

export function notePodOperation(signal: AbortSignal | undefined, operation?: Operation) {
  if (!signal) return;
  if (operation) operations.set(signal, operation);
  else operations.delete(signal);
}

export const podOperation = (signal?: AbortSignal) => signal && operations.get(signal);

export function logPodDiagnostic(
  event: "failure" | "more-failures" | "deadline" | "refusal",
  fields: Record<string, string | number | readonly string[] | undefined>,
) {
  try {
    logPackageDiscovery(`Pod discovery ${event} ${JSON.stringify(fields)}`);
  } catch {} // Diagnostics must not prevent an existing refusal or abort.
}

export function logPodRefusal(request: string, reason: string, root?: string | readonly string[]) {
  logPodDiagnostic("refusal", {
    request,
    reason,
    ...(typeof root === "string" ? { root } : { roots: root }),
  });
}

export function logPodFailure(
  root: string,
  scan: "metadata" | "capture",
  child: string | undefined,
  operation: Operation | undefined,
  error: unknown,
  started: number,
) {
  const code =
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    errnoCodes.has(error.code)
      ? error.code
      : "other";
  logPodDiagnostic("failure", {
    root,
    scan,
    child,
    operation,
    code,
    elapsedMs: Math.round(performance.now() - started),
  });
}

const childFailureLimit = 32;
export function podChildFailures(root: string, scan: "metadata" | "capture") {
  let count = 0;
  return {
    failure(child: string, operation: Operation | undefined, error: unknown, started: number) {
      if (++count <= childFailureLimit) logPodFailure(root, scan, child, operation, error, started);
    },
    flush() {
      if (count > childFailureLimit)
        logPodDiagnostic("more-failures", { root, scan, count: count - childFailureLimit });
      return count;
    },
  };
}

/** Scan diagnostics reach both the host logger and a bounded, asynchronously written `pe.db` `kv` tail. */
export function bindPackageScanLogger(
  log: (message: string) => void,
  file?: PackageScanLogTarget | StoredLog<string>,
) {
  const target = file ? ("root" in file ? file.root : file.machine) : undefined;
  const legacyPath = file
    ? "root" in file
      ? join("path" in file.root ? file.root.path : file.root.state, "pod-discovery.jsonl")
      : file.path
    : undefined;
  if (target && legacyPath) {
    try {
      migrateKvLogBounded(
        target,
        POD_DISCOVERY_LOG_NS,
        "tail",
        legacyPath,
        packageScanLogLineLimit,
      );
    } catch (error) {
      log(`Pod scan log migration failed: ${String(error)}`);
    }
  }
  let queued: string[] = [];
  let writing: Promise<void> | undefined;
  const flush = async () => {
    while (target && (writing || queued.length)) {
      if (!writing) {
        const batch = queued;
        queued = [];
        writing = appendKvLogBounded(
          target,
          POD_DISCOVERY_LOG_NS,
          "tail",
          batch,
          packageScanLogLineLimit,
          legacyPath,
        )
          .catch((error) => log(`Pod scan log append failed: ${String(error)}`))
          .finally(() => {
            writing = undefined;
          });
      }
      await writing;
    }
  };
  scanLog = (message) => {
    // Persist only scan diagnostics. A slow disk cannot grow the in-memory queue either.
    if (
      target &&
      /^Pod (?:folder (?:metadata )?scan (?:start|end)|discovery (?:failure|more-failures|deadline|refusal)) /.test(
        message,
      )
    ) {
      queued.push(`${new Date().toISOString()} ${message}`);
      queued = queued.slice(-packageScanLogLineLimit);
      if (!writing) void flush();
    }
    log(message);
  };
  return flush;
}
