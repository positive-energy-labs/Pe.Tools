/**
 * The one heavy-command launcher. `pnpm verify`, `pnpm gate`, `pnpm test`, `pnpm codegen` (both
 * stages) and `pnpm tla` reach it before any tool loads, so Vite, Vitest and TLC start with their
 * worker count already decided:
 *
 *   node scripts/launch.ts <label> -- <command...>    run a command under a heavy slot
 *   await admit("<label>")                             first statement of a self-leasing script
 *
 * POSIX, outside CI: `reservation.py launch` takes one of PE_HEAVY_SLOTS host-wide slots, sizes a
 * worker grant from CPU pressure, exports it (PE_HEAVY_GRANT, PE_HEAVY_HOME, PE_LOCAL_MAX_WORKERS),
 * and supervises the workload. A launch inside a leased workload only asks Python whether the
 * inherited grant is still live, then runs in place: no second slot, no deadlock. An invalid
 * grant stops the launch (exit 3) instead of acquiring around it.
 * Direct and unleased: Windows (unchanged), CI (unchanged), watch sessions (never leased), and a
 * POSIX host without Python 3.9+ (said once on stderr). Direct `vp test` / `vitest` stay unmanaged
 * and only read PE_LOCAL_MAX_WORKERS (tests/local-workers.ts).
 */
import { spawn, spawnSync } from "node:child_process";
import { constants } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const RESERVATION = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../.agents/skills/execute/reservation.py",
);
type Label = "verify" | "gate" | "test" | "codegen" | "tlc";
type Admission =
  | { mode: "direct"; note?: string }
  | { mode: "inherit" }
  | { mode: "launch"; python: string };

const WATCH = new Set(["watch", "--watch"]);

function python(env: NodeJS.ProcessEnv): string | undefined {
  for (const candidate of ["python3", "python"]) {
    const probe = spawnSync(
      candidate,
      ["-c", "import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)"],
      { env, stdio: "ignore" },
    );
    if (probe.status === 0) return candidate;
  }
  return undefined;
}

/** How this invocation runs. Never spawns more than the Python probe and, nested, one grant check. */
function admission(args: readonly string[], env = process.env): Admission {
  if (args.some((arg) => WATCH.has(arg)))
    return { mode: "direct", note: "watch sessions are never leased" };
  if (process.platform === "win32" || env.CI) return { mode: "direct" };
  const interpreter = python(env);
  if (!interpreter)
    return { mode: "direct", note: "no Python 3.9+ on PATH, so this runs without a heavy slot" };
  if (!env.PE_HEAVY_GRANT) return { mode: "launch", python: interpreter };
  const check = spawnSync(interpreter, [RESERVATION, "grant-check"], { env, stdio: "inherit" });
  if (check.status !== 0) process.exit(check.status ?? 3);
  return { mode: "inherit" };
}

function relay(command: string, args: readonly string[], shell = false): Promise<number> {
  const child = spawn(command, args, { stdio: "inherit", shell });
  const forward = (signal: NodeJS.Signals) => child.kill(signal);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, forward);
  return new Promise((done) => {
    child.on("error", (error) => {
      console.error(error.message);
      done(127);
    });
    child.on("exit", (code, signal) =>
      done(code ?? 128 + (signal ? constants.signals[signal] : 1)),
    );
  });
}

function leased(label: Label, plan: Admission): plan is { mode: "launch"; python: string } {
  if (plan.mode === "direct" && plan.note) console.error(`heavy launch ${label}: ${plan.note}`);
  if (plan.mode === "inherit")
    process.env.PE_HEAVY_DEPTH = String(Number(process.env.PE_HEAVY_DEPTH ?? 0) + 1);
  return plan.mode === "launch";
}

/**
 * First statement of a self-leasing script. Returns when this process should do the work (direct,
 * or inside a live grant); otherwise reruns this same script under a fresh lease and exits with it.
 */
export async function admit(label: Label): Promise<void> {
  const argv = process.argv.slice(1);
  const plan = admission(argv);
  if (!leased(label, plan)) return;
  const rerun = [process.execPath, ...process.execArgv, ...argv];
  process.exit(await relay(plan.python, [RESERVATION, "launch", label, "--", ...rerun]));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [label, separator, ...command] = process.argv.slice(2);
  const labels: readonly string[] = ["verify", "gate", "test", "codegen", "tlc"];
  if (!label || !labels.includes(label) || separator !== "--" || !command[0]) {
    console.error(`usage: node scripts/launch.ts <${labels.join("|")}> -- <command...>`);
    process.exit(2);
  }
  const plan = admission(command);
  process.exitCode = leased(label as Label, plan)
    ? await relay(plan.python, [RESERVATION, "launch", label, "--", ...command])
    : await relay(command[0], command.slice(1), process.platform === "win32");
}
