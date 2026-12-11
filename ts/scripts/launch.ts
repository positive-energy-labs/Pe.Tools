/** Run one bounded command through reservation.py before loading the command's tools. */
import { spawnSync } from "node:child_process";
import { constants } from "node:os";
import { resolve } from "node:path";

const reservation = resolve(import.meta.dirname, "../../.agents/skills/execute/reservation.py");

function python(env: NodeJS.ProcessEnv): string | undefined {
  for (const candidate of ["python3", "python"]) {
    const probe = spawnSync(
      candidate,
      ["-c", "import sys; sys.version_info >= (3, 9) or sys.exit(1); print(sys.executable)"],
      { env, encoding: "utf8", timeout: 2_000, killSignal: "SIGKILL" },
    );
    if (probe.status === 0 && probe.stdout.trim()) return probe.stdout.trim();
  }
}

const [label, separator, command, ...args] = process.argv.slice(2);
if (!label || separator !== "--" || !command) {
  console.error("usage: node scripts/launch.ts <label> -- <command...>");
  process.exit(2);
}

const env = { ...process.env };
const watch = label === "test" && args.some((arg) => arg === "watch" || arg === "--watch");
const direct =
  process.platform === "win32" ||
  env.CI ||
  env.PE_HEAVY === "off" ||
  watch ||
  (label === "gate" && args.includes("--fmt"));
if (!direct) {
  const interpreter = python(env);
  if (interpreter) {
    // Replace the public launcher PID. The Python supervisor receives signals directly.
    process.execve(
      interpreter,
      [interpreter, reservation, "run", label, "--", command, ...args],
      env,
    );
  }
  console.error(`heavy launch ${label}: no working Python 3.9+ on PATH`);
  if (env.PE_HEAVY_GRANT !== undefined) process.exit(3);
  console.error("Running without a heavy slot.");
}

delete env.PE_HEAVY_GRANT;
delete env.PE_HEAVY_DEPTH;
const bin = command === "node" ? process.execPath : command;
const child = spawnSync(bin, args, {
  env,
  stdio: "inherit",
  shell: process.platform === "win32" && bin !== process.execPath,
});
if (child.error) console.error(child.error.message);
process.exitCode = child.status ?? (child.signal ? 128 + constants.signals[child.signal] : 127);
