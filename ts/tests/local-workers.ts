/**
 * Shared TypeScript bridge to `.agents/skills/execute/reservation.py` — the single source of truth
 * for pressure-aware worker sizing, host-wide heavy slots, grant inheritance, and check receipts.
 *
 * - `localMaxWorkers()` reads `PE_LOCAL_MAX_WORKERS` (0 = uncapped) or inherited `PE_HEAVY_GRANT`,
 *   otherwise queries `reservation.py grant --json` so direct Vitest / TLC runs obey live sizing.
 * - `ensureHeavySlot()` re-execs standalone heavy Node entrypoints (`verify.ts`, `gate.ts`,
 *   `run-tlc.ts`, `with-slot.ts`, stale `ops-catalog-hash.ts`) under `reservation.py slot <kind>`
 *   unless already covered by a live parent `PE_HEAVY_GRANT` (preventing nested deadlocks).
 * - `acquireHeavySlotHold()` holds a slot via `reservation.py hold <kind>` for Vitest globalSetup
 *   when a caller invokes `vp test` / `vitest` directly outside `verify` / `pnpm test` / `machine.py`.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { availableParallelism } from "node:os";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export type HeavyKind = "suite" | "codegen" | "verify" | "guards" | "tlc";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const RESERVATION_SCRIPT = resolve(REPO_ROOT, ".agents/skills/execute/reservation.py");

interface HeavyGrant {
  pid: number;
  workers: number;
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function parseLiveGrant(env: NodeJS.ProcessEnv): HeavyGrant | null {
  const raw = env.PE_HEAVY_GRANT?.trim();
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const { pid, workers, home } = parsed as { pid?: unknown; workers?: unknown; home?: unknown };
    const configuredHome = env.PE_RESERVATION_HOME?.trim();
    if (configuredHome && (typeof home !== "string" || resolve(home) !== resolve(configuredHome))) {
      return null;
    }
    if (
      typeof pid === "number" &&
      typeof workers === "number" &&
      Number.isInteger(workers) &&
      workers >= 0 &&
      pidAlive(pid)
    ) {
      return { pid, workers };
    }
  } catch {}
  return null;
}

function hasLiveHeavyGrant(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.PE_MACHINE_RESERVATION_JOB) || parseLiveGrant(env) !== null;
}

function pythonCandidates(): readonly string[] {
  return process.platform === "win32" ? ["python"] : ["python", "python3"];
}

function buildGrantEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env === process.env) return process.env;
  const merged: NodeJS.ProcessEnv = {};
  for (const key of [
    "PATH",
    "HOME",
    "USERPROFILE",
    "SystemRoot",
    "LOCALAPPDATA",
    "PATHEXT",
    "PE_RESERVATION_HOME",
  ]) {
    if (process.env[key] !== undefined) merged[key] = process.env[key];
  }
  return { ...merged, ...env };
}

function queryWorkerGrant(env: NodeJS.ProcessEnv): number | null {
  const childEnv = buildGrantEnv(env);
  for (const bin of pythonCandidates()) {
    try {
      const stdout = execFileSync(bin, [RESERVATION_SCRIPT, "grant", "--json"], {
        env: childEnv,
        encoding: "utf8",
        timeout: 5000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const parsed: unknown = JSON.parse(stdout);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "workers" in parsed &&
        typeof parsed.workers === "number" &&
        Number.isInteger(parsed.workers) &&
        parsed.workers >= 0
      ) {
        return parsed.workers;
      }
      return null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      return null;
    }
  }
  return null;
}

export function localMaxWorkers(env: NodeJS.ProcessEnv = process.env): { maxWorkers?: number } {
  const raw = env.PE_LOCAL_MAX_WORKERS?.trim();
  if (env.CI || raw === "0") return {};
  const cap = Number(raw);
  if (raw && Number.isInteger(cap) && cap > 0) return { maxWorkers: cap };
  const grant = parseLiveGrant(env);
  if (grant) return grant.workers === 0 ? {} : { maxWorkers: grant.workers };
  const queried = queryWorkerGrant(env);
  if (queried === 0) return {};
  return { maxWorkers: queried !== null && queried > 0 ? queried : 4 };
}

/** Worker count for TLC: PE_TLA_WORKERS wins, else localMaxWorkers() (capped at 24), else availableParallelism(). */
export function tlcWorkers(env: NodeJS.ProcessEnv = process.env): number {
  if (env.PE_TLA_WORKERS !== undefined) {
    const explicit = Number(env.PE_TLA_WORKERS);
    if (!Number.isSafeInteger(explicit) || explicit < 1) {
      throw new Error("PE_TLA_WORKERS must be a positive integer");
    }
    return explicit;
  }
  const granted = localMaxWorkers(env).maxWorkers;
  return Math.min(24, granted ?? availableParallelism());
}

export function ensureHeavySlot(kind: HeavyKind): void {
  if (process.env.CI || hasLiveHeavyGrant(process.env)) return;
  const args = [
    RESERVATION_SCRIPT,
    "slot",
    kind,
    "--",
    process.execPath,
    ...process.execArgv,
    ...process.argv.slice(1),
  ];
  let lastError: unknown;
  for (const bin of pythonCandidates()) {
    const wrapped = spawnSync(bin, args, { stdio: "inherit" });
    if (wrapped.error && (wrapped.error as NodeJS.ErrnoException).code === "ENOENT") {
      lastError = wrapped.error;
      continue;
    }
    if (wrapped.error) throw wrapped.error;
    process.exit(wrapped.status ?? 1);
  }
  throw new Error("Heavy-slot admission requires python on PATH.", { cause: lastError });
}

export async function acquireHeavySlotHold(kind: HeavyKind): Promise<() => Promise<void>> {
  if (process.env.CI || hasLiveHeavyGrant(process.env)) return async () => {};
  const args = [
    RESERVATION_SCRIPT,
    "hold",
    kind,
    "--argv-json",
    JSON.stringify(process.argv.slice(0, 6)),
  ];
  for (const bin of pythonCandidates()) {
    const child = spawn(bin, args, {
      stdio: ["pipe", "pipe", "inherit"],
      windowsHide: true,
    });
    child.stdin.on("error", () => {});
    const outcome = await new Promise<
      { ok: true; grant: string; workers: number } | { ok: false; enoent: boolean; reason: string }
    >((resolveOutcome) => {
      let settled = false;
      const finish = (
        value:
          | { ok: true; grant: string; workers: number }
          | { ok: false; enoent: boolean; reason: string },
      ) => {
        if (settled) return;
        settled = true;
        lines.close();
        resolveOutcome(value);
      };
      const lines = createInterface({ input: child.stdout });
      lines.once("line", (line) => {
        try {
          const parsed = JSON.parse(line) as { grant?: unknown; workers?: unknown };
          if (typeof parsed.grant === "string" && typeof parsed.workers === "number") {
            finish({ ok: true, grant: parsed.grant, workers: parsed.workers });
            return;
          }
        } catch {}
        finish({ ok: false, enoent: false, reason: `unexpected hold response: ${line}` });
      });
      child.once("error", (error) => {
        finish({
          ok: false,
          enoent: (error as NodeJS.ErrnoException).code === "ENOENT",
          reason: error.message,
        });
      });
      child.once("exit", (code, signal) => {
        finish({
          ok: false,
          enoent: false,
          reason: `heavy-slot hold exited before admission (exit ${code ?? signal ?? "unknown"})`,
        });
      });
    });

    if (!outcome.ok) {
      if (outcome.enoent) continue;
      throw new Error(outcome.reason);
    }

    process.env.PE_HEAVY_GRANT = outcome.grant;
    if (!process.env.PE_LOCAL_MAX_WORKERS) {
      process.env.PE_LOCAL_MAX_WORKERS = String(outcome.workers);
    }
    return async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const code = typeof process.exitCode === "number" ? process.exitCode : 0;
      await new Promise<void>((done) => {
        const timer = setTimeout(() => {
          try {
            child.kill();
          } catch {}
          done();
        }, 3000);
        timer.unref();
        child.once("exit", () => {
          clearTimeout(timer);
          done();
        });
        try {
          child.stdin.end(`${code}\n`);
        } catch {
          clearTimeout(timer);
          done();
        }
      });
    };
  }
  throw new Error("Heavy-slot admission requires python on PATH.");
}
