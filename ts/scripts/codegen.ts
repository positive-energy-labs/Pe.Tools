/**
 * `pnpm codegen`: the host-contracts projection, then the command table that derives from it, under
 * one heavy lease so a second codegen cannot start between the stages.
 */
import { spawnSync } from "node:child_process";
import { admit } from "./launch.ts";

await admit("codegen");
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
    process.exit(done.status ?? 1);
  }
}
