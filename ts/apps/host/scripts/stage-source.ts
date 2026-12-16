import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { sha256File } from "../../../packages/mcps/src/shared/archive-cache.ts";

// Tracked source ships as one archive: thousands of loose files cost MSI install time.
// Installed Pea extracts it on first use (installedSourceTree in @pe/mcps source-tree.ts).
export async function stageSource(
  repo = resolve(import.meta.dirname, "../../../.."),
  payload = resolve(import.meta.dirname, "../dist-installed"),
) {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const commit = git("rev-parse", "HEAD");
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`source staging: invalid HEAD '${commit}'`);
  const dirty = git("status", "--porcelain", "--untracked-files=normal");
  if (dirty) throw new Error(`source staging requires a clean checkout:\n${dirty}`);
  if (!git("ls-files", "Pe.Tools.slnx"))
    throw new Error("source staging: HEAD has no Pe.Tools.slnx");

  mkdirSync(payload, { recursive: true });
  rmSync(join(payload, "src"), { recursive: true, force: true }); // Earlier payloads shipped loose src/.
  const archive = join(payload, "src.tar.gz");
  git("archive", "--format=tar.gz", "-o", archive, commit);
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
