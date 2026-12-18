#!/usr/bin/env node
// Stop a run's Arm B host (graceful, then lingering-process sweep) and optionally delete the run.
//
//   node teardown-run.mjs --run <runDir> [--delete]
//
// Grade before --delete: T4 grading reads the agent's change from work/. A run folder holds no
// registered git worktree (work/ is a standalone repo borrowing objects), so deletion is a plain rm.
import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { readJson } from "./lib.mjs";

const { values } = parseArgs({ options: { run: { type: "string" }, delete: { type: "boolean", default: false } } });
if (!values.run) {
  console.error("usage: teardown-run.mjs --run <runDir> [--delete]");
  process.exit(2);
}
const runDir = resolve(values.run);
const manifest = readJson(join(runDir, ".t5", "manifest.json"));
let stop = null;
if (manifest.armB && existsSync(join(manifest.armB.envDir, "env.json"))) {
  try {
    stop = JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname, "env-p3.mjs"), "stop", "--dir", manifest.armB.envDir], { encoding: "utf8" }));
  } catch (error) {
    stop = { clean: false, error: String(error.stdout ?? error) };
  }
}
if (values.delete) {
  execFileSync("chmod", ["-R", "u+w", runDir]);
  rmSync(runDir, { recursive: true, force: true });
}
console.log(JSON.stringify({ runDir, stop, deleted: values.delete && !existsSync(runDir) }, null, 2));
process.exitCode = stop && !stop.clean ? 1 : 0;
