#!/usr/bin/env node
// Prepare one blind benchmark run folder.
//
//   node prepare-run.mjs --arm A|B --task T1..T5 --runs-root <dir> [--run-id <id>] [--checkout <repo>]
//
// Creates <runs-root>/<run-id>/ with:
//   BRIEF.md            the only text the agent should be given (common + arm tools + task)
//   inputs/             identical in both arms, then made read-only
//   outputs/            where the agent writes
//   work/               a private checkout of 09b1d669f (deps installed, host-contracts codegen run).
//                       A fresh `git init` that borrows objects through alternates: no refs, no
//                       remote, no worktree registered in any other repository.
//   .t5/manifest.json   hashes and paths the grader uses
//   .t5/env/            Arm B only: the isolated Pe.Host (env-p3.mjs); stop it with teardown-run.mjs
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { buildInputs } from "./fixtures.mjs";
import { BASE_SHA, checkoutRoot, hashTree, readJson, writeJson } from "./lib.mjs";

const { values } = parseArgs({
  options: {
    arm: { type: "string" },
    task: { type: "string" },
    "runs-root": { type: "string" },
    "run-id": { type: "string" },
    checkout: { type: "string" },
    // Grader selftests only: skip dependency install + codegen in work/ (the agent runs never use it).
    lite: { type: "boolean", default: false },
  },
});
const arm = values.arm;
const tasks = readJson(join(import.meta.dirname, "tasks.json"));
const task = tasks.tasks.find((t) => t.id === values.task);
if (!["A", "B"].includes(arm) || !task || !values["runs-root"]) {
  console.error("usage: prepare-run.mjs --arm A|B --task T1..T5 --runs-root <dir> [--run-id <id>]");
  process.exit(2);
}
const checkout = checkoutRoot(values.checkout);
const runId = values["run-id"] ?? `${task.id}-${arm}-${randomBytes(3).toString("hex")}`;
const runDir = resolve(values["runs-root"], runId);
if (existsSync(runDir)) throw new Error(`${runDir} exists`);
const t0 = performance.now();
const step = (label, fn) => {
  const s = performance.now();
  const r = fn();
  timings[label] = Number((performance.now() - s).toFixed(0));
  return r;
};
const timings = {};
const sh = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

mkdirSync(join(runDir, "outputs"), { recursive: true });
mkdirSync(join(runDir, ".t5"), { recursive: true });
const { captureSha } = step("inputs", () => buildInputs(checkout, join(runDir, "inputs")));
sh("chmod", ["-R", "a-w", join(runDir, "inputs")]);

const work = join(runDir, "work");
step("work-checkout", () => {
  const objects = resolve(checkout, sh("git", ["-C", checkout, "rev-parse", "--git-common-dir"]).trim(), "objects");
  sh("git", ["init", "-q", work]);
  writeFileSync(join(work, ".git", "objects", "info", "alternates"), objects + "\n");
  sh("git", ["-C", work, "update-ref", "refs/heads/base", BASE_SHA]);
  sh("git", ["-C", work, "checkout", "-q", "base"]);
  sh("git", ["-C", work, "config", "user.name", "t5-agent"]);
  sh("git", ["-C", work, "config", "user.email", "t5-agent@localhost"]);
});
if (!values.lite) {
  step("work-install", () => sh("pnpm", ["install", "--offline", "--frozen-lockfile"], join(work, "ts")));
  step("work-codegen", () => sh("pnpm", ["--filter", "@pe/host-contracts", "codegen"], join(work, "ts")));
}

let env = null;
if (arm === "B") {
  const envDir = join(runDir, ".t5", "env");
  step("armB-host", () =>
    sh(process.execPath, [join(import.meta.dirname, "env-p3.mjs"), "start", "--dir", envDir, "--checkout", checkout]),
  );
  env = { dir: envDir, ...readJson(join(envDir, "env.json")) };
}

const brief = [
  tasks.common,
  tasks.arms[arm].brief.replace("ENV_SH", env ? join(env.dir, "env.sh") : "(none)"),
  task.brief,
].join("\n\n");
writeFileSync(join(runDir, "BRIEF.md"), brief + "\n");

const manifest = {
  schema: "t5-run/1",
  runId,
  arm,
  task: task.id,
  preparedAt: new Date().toISOString(),
  lite: values.lite,
  checkout,
  base: BASE_SHA,
  captureSha256: captureSha,
  inputs: hashTree(join(runDir, "inputs")),
  work: { path: work, head: sh("git", ["-C", work, "rev-parse", "HEAD"]).trim() },
  armB: env
    ? {
        envDir: env.dir,
        firmFile: env.firmSeed.path,
        firmSha256: env.firmSeed.sha256,
        userTierFile: join(env.home, "Settings", "ducts.json"),
        userTierExistedAtStart: existsSync(join(env.home, "Settings", "ducts.json")),
        origin: env.origin,
      }
    : null,
  briefSha256: execFileSync("sha256sum", [join(runDir, "BRIEF.md")], { encoding: "utf8" }).split(" ")[0],
  timingsMs: { ...timings, total: Number((performance.now() - t0).toFixed(0)) },
};
writeJson(join(runDir, ".t5", "manifest.json"), manifest);
console.log(JSON.stringify({ runDir, brief: join(runDir, "BRIEF.md"), timingsMs: manifest.timingsMs }, null, 2));
