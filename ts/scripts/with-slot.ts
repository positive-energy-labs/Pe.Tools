/**
 * Runs a workspace script command under one host-wide heavy slot from reservation.py.
 * Usage: node scripts/with-slot.ts <suite|codegen|verify|guards|tlc> -- <command...>
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { ensureHeavySlot, type HeavyKind } from "../tests/local-workers.ts";

const VALID_KINDS = new Set<HeavyKind>(["suite", "codegen", "verify", "guards", "tlc"]);
const sep = process.argv.indexOf("--");
const kind = process.argv[2] as HeavyKind | undefined;
const command = sep >= 0 ? process.argv.slice(sep + 1) : [];

if (!kind || !VALID_KINDS.has(kind) || !command.length) {
  console.error(
    "Usage: node scripts/with-slot.ts <suite|codegen|verify|guards|tlc> -- <command...>",
  );
  process.exit(2);
}

ensureHeavySlot(kind);

const root = resolve(import.meta.dirname, "..");
const [bin, ...args] = command;
const vp = resolve(root, "node_modules/vite-plus/bin/vp");
const [exec, execArgs] = bin === "vp" ? [process.execPath, [vp, ...args]] : [bin, args];
const done = spawnSync(exec, execArgs, {
  stdio: "inherit",
  shell: process.platform === "win32" && exec !== process.execPath,
});
if (done.error) throw done.error;
process.exit(done.status ?? 1);
