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
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  console.log(modelCheckInputHash());
