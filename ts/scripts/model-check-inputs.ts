/**
 * The files a TLA+ model check's verdict depends on, and a hash of their content. verify.ts reads the
 * list to decide whether the stage runs; the main check's workflow runs this file to key the cache that
 * records "these exact inputs already passed", so the two can never disagree.
 *
 * The models, the runner and its pinned JDK/TLC (tools/kernel-tla), the host-world library models,
 * the SDK fence model the runner reads through the global.json SDK pin, mise.toml's Java (CI runs TLC
 * under it with PE_TLA_USE_JAVA_HOME), the driver, and this list.
 *
 * Run directly, it prints the hash of the committed (indexed) content of those files.
 *
 * Locally the full runner (run-tlc.ts with no model names) records a green run's working-tree input
 * hash in this checkout's ignored `.artifacts/`; verify.ts skips the stage while that hash still
 * matches, so a crusade's repeated verifies on unchanged models do not rerun TLC.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export const modelCheckInputs = [
  "ts/tools/kernel-tla/",
  "ts/tools/host-world/models/",
  "global.json",
  "mise.toml",
  "ts/scripts/verify.ts",
  "ts/scripts/model-check-inputs.ts",
];

/** Hash of every indexed input file's path and blob id; a clean CI checkout indexes exactly its tree. */
export function modelCheckInputHash(): string {
  const listed = spawnSync("git", ["ls-files", "-s", "--", ...modelCheckInputs], {
    cwd: ROOT,
    encoding: "utf8",
  });
  if (listed.status !== 0 || !listed.stdout.trim())
    throw new Error(`git ls-files over the model-check inputs failed: ${listed.stderr}`);
  return createHash("sha256").update(listed.stdout).digest("hex");
}

/**
 * Hash of the inputs as this checkout sees them: tracked and untracked (not ignored) files, with
 * working-tree content, so an uncommitted model edit changes it. A deleted tracked file hashes as such.
 */
export function modelCheckWorktreeHash(): string {
  const listed = spawnSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...modelCheckInputs],
    { cwd: ROOT, encoding: "utf8" },
  );
  if (listed.status !== 0 || !listed.stdout)
    throw new Error(`git ls-files over the model-check inputs failed: ${listed.stderr}`);
  const hash = createHash("sha256");
  for (const file of [...new Set(listed.stdout.split("\0").filter(Boolean))].sort()) {
    hash.update(`${file}\0`);
    try {
      hash.update(readFileSync(resolve(ROOT, file)));
    } catch {
      hash.update("\0deleted");
    }
    hash.update("\0");
  }
  return hash.digest("hex");
}

/** This checkout's record of the last full green model-check run; ignored, never committed. */
const modelCheckPassFile = resolve(ROOT, ".artifacts/model-checks/passed-input.sha");

function modelCheckPassed(hash: string): boolean {
  try {
    return readFileSync(modelCheckPassFile, "utf8").trim() === hash;
  } catch {
    return false;
  }
}

export function recordModelCheckPass(hash: string): void {
  mkdirSync(dirname(modelCheckPassFile), { recursive: true });
  const staged = `${modelCheckPassFile}.${process.pid}`;
  writeFileSync(staged, `${hash}\n`, "utf8");
  renameSync(staged, modelCheckPassFile);
}

/**
 * Exception to "the full check runs everything": verify.ts's TLA+ stage (model checks and their
 * mutants, 725 of 1,912 s in a full local run on 2026-12-08) runs only when its inputs may not have
 * passed yet. A model check's verdict depends only on the files above. What still holds:
 * - In CI the stage always runs unless the workflow's cache says these exact inputs already passed
 *   (PE_MODEL_CHECKS_PASSED equals the current input hash). History is not trusted in CI: a manual
 *   run, a force push or a replaced waiting run leaves no commit range that covers every landing.
 * - Locally it is skipped when this checkout's last full green run (run-tlc.ts records it) had the
 *   same working-tree input hash. Otherwise it runs when any input differs from the merge-base with
 *   origin/main, including uncommitted and untracked files, and whenever there is no such base.
 * - A candidate branch and --model-checks always run it.
 */
export function modelCheckDecision(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): { run: boolean; reason: string } {
  const git = (...args: string[]) => {
    const r = spawnSync("git", args, { cwd: ROOT, encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : undefined;
  };
  if (argv.includes("--model-checks")) return { run: true, reason: "--model-checks" };
  const branch = env.GITHUB_REF_NAME ?? git("rev-parse", "--abbrev-ref", "HEAD");
  if (branch?.startsWith("candidate/")) return { run: true, reason: `candidate branch ${branch}` };
  if (env.CI) {
    const hash = modelCheckInputHash();
    return env.PE_MODEL_CHECKS_PASSED === hash
      ? { run: false, reason: `the cache records a pass for input hash ${hash.slice(0, 12)}` }
      : { run: true, reason: "CI, and no cache record that these inputs passed" };
  }
  const local = modelCheckWorktreeHash();
  if (modelCheckPassed(local))
    return { run: false, reason: `this checkout last passed input hash ${local.slice(0, 12)}` };
  const head = git("rev-parse", "HEAD");
  const base = git("merge-base", "HEAD", "origin/main");
  if (!base || base === head)
    return { run: true, reason: "no comparison base (HEAD is the merge-base with origin/main)" };
  // Against the working tree, so an uncommitted model edit counts too.
  const changed = git("diff", "--name-only", base, "--", ...modelCheckInputs);
  const untracked = git("ls-files", "--others", "--exclude-standard", "--", ...modelCheckInputs);
  if (changed === undefined || untracked === undefined)
    return { run: true, reason: "git diff failed" };
  const files = [...changed.split("\n"), ...untracked.split("\n")].filter(Boolean);
  return files.length
    ? { run: true, reason: `${files.length} input(s) changed since ${base.slice(0, 12)}` }
    : { run: false, reason: `no model-check input changed since ${base.slice(0, 12)}` };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  console.log(modelCheckInputHash());
