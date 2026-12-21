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
