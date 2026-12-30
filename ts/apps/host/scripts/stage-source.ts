import { execFileSync } from "node:child_process";
import { mkdirSync, statSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { sha256File } from "../../../packages/mcps/src/shared/archive-cache.ts";

const repository =
  (cwd: string) =>
  (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

export async function stageSource(
  repo = resolve(import.meta.dirname, "../../../.."),
  payload = resolve(import.meta.dirname, "../dist-installed"),
) {
  const git = repository(repo);
  const commit = git("rev-parse", "HEAD");
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`source staging: invalid HEAD '${commit}'`);
  const dirty = git("status", "--porcelain", "--untracked-files=normal");
  if (dirty) throw new Error(`source staging requires a clean checkout:\n${dirty}`);
  if (!git("ls-files", "Pe.Tools.slnx"))
    throw new Error("source staging: HEAD has no Pe.Tools.slnx");

  return archiveSource(repo, payload, commit);
}

export async function archiveSource(repo: string, payload: string, commit: string) {
  const git = repository(repo);
  mkdirSync(payload, { recursive: true });
  rmSync(join(payload, "src"), { recursive: true, force: true });
  const archive = join(payload, "src.tar.gz");
  const include = [
    "Pe.Tools.slnx",
    "ts/*.ts",
    "dotnet/*.cs",
    "ts/apps/host/src/pages/pe.js",
  ].filter((pattern) => git("ls-files", "--", pattern));
  git(
    "archive",
    "--format=tar.gz",
    "-9",
    "-o",
    archive,
    commit,
    ...include,
    ":!*Tests*",
    ":!*/tests/*",
    ":!*/test/*",
    ":!*.test.*",
    ":!*.spec.*",
    ":!*.typecheck.*",
    ":!*/test-*.ts",
    ":!*.g.cs",
    ":!*generated*",
    ":!*Generated*",
    ":!*.d.ts",
    ":!*/web/*",
    ":!ts/packages/ui/*",
    ":!dotnet/Pe.Dev*",
    ":!ts/scripts/*",
    ":!ts/apps/host/scripts/*",
    ":!ts/apps/pea/*",
  );
  if (statSync(archive).size > 2_500_000) throw Error("Source archive exceeds 2.5 MB");
  const sha256 = await sha256File(archive);
  writeFileSync(
    join(payload, "src-manifest.json"),
    `${JSON.stringify({ commit, sha256 }, null, 2)}\n`,
  );
  return { commit, archive, sha256 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { commit, archive } = await stageSource();
  console.log(`staged tracked source ${commit} -> ${archive}`);
}
