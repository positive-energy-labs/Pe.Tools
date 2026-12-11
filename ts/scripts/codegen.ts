/** Generate the host contracts and their command table within the root codegen launch. */
import { spawnSync } from "node:child_process";
import { constants } from "node:os";

const stages: [string, ...string[]][] = [
  ["pnpm", "--fail-if-no-match", "--filter", "@pe/host-contracts", "codegen"],
  [process.execPath, "scripts/refresh-command-table.ts"],
];
for (const [bin, ...args] of stages) {
  const done = spawnSync(bin, args, {
    cwd: import.meta.dirname + "/..",
    stdio: "inherit",
    shell: process.platform === "win32" && bin !== process.execPath,
  });
  if (done.status !== 0) {
    if (done.error) console.error(done.error.message);
    process.exit(done.status ?? (done.signal ? 128 + constants.signals[done.signal] : 1));
  }
}
