import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sharedCache } from "./shared-cache.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export const modelCheckInputs = [
  "ts/tools/kernel-tla/",
  "ts/tools/host-world/models/",
  "global.json",
  "mise.toml",
  "ts/scripts/model-check-inputs.ts",
];

export function modelCheckInputHash(): string {
  const git = (args: string[], input?: string) => {
    const done = spawnSync("git", args, { cwd: ROOT, encoding: "utf8", input });
    if (done.status !== 0 || !done.stdout.trim())
      throw new Error(`git ${args[0]} over the model-check inputs failed: ${done.stderr}`);
    return done.stdout;
  };
  const listed = git([
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
    ...modelCheckInputs,
  ]);
  const files = [...new Set(listed.trim().split("\n"))]
    .filter((file) => existsSync(resolve(ROOT, file)))
    .sort();
  const blobs = git(["hash-object", "--stdin-paths"], `${files.join("\n")}\n`);
  return createHash("sha256").update(files.join("\n")).update("\0").update(blobs).digest("hex");
}

export const modelCheckRecord = (hash: string): string => join(sharedCache("model-checks"), hash);

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  console.log(modelCheckInputHash());
