import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { productInstallLayout } from "@pe/host-contracts/contracts";
import { resolveLaneAndRoot } from "@pe/runtime/runtime-owner";
import { extractArchiveOnce } from "../shared/archive-cache.ts";

declare const __PE_SOURCE_COMMIT__: string;

export type PeSourceTree = { root: string; sha: string; dirty: boolean };

export async function peSourceTree(): Promise<PeSourceTree> {
  const owner = resolveLaneAndRoot();
  if (owner.lane === "dev") {
    const root = owner.sourceRoot!;
    const sha = git(root, ["rev-parse", "HEAD"]);
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`Pe.Tools source HEAD is invalid: '${sha}'.`);
    return {
      root,
      sha,
      dirty: git(root, ["status", "--porcelain", "--untracked-files=normal"]).length > 0,
    };
  }
  return installedSourceTree(
    owner.installedRoot!,
    typeof __PE_SOURCE_COMMIT__ === "undefined" ? "" : __PE_SOURCE_COMMIT__,
  );
}

/** Installed Hosts ship tracked source as one archive; first use extracts it under the install root. */
export async function installedSourceTree(
  installedRoot: string,
  builtCommit: string,
): Promise<PeSourceTree> {
  const host = dirname(join(installedRoot, productInstallLayout["VersionedApp:host"]));
  const manifestPath = join(host, "src-manifest.json");
  if (!existsSync(manifestPath))
    throw new Error(`Installed Pe.Tools source manifest is missing beside '${host}'.`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    commit?: unknown;
    sha256?: unknown;
  };
  const sha = typeof manifest.commit === "string" ? manifest.commit : "";
  if (!/^[0-9a-f]{40}$/.test(sha) || sha !== builtCommit)
    throw new Error(
      `Installed Pe.Tools source commit '${sha || "missing"}' does not match '${builtCommit || "missing"}'.`,
    );
  if (typeof manifest.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(manifest.sha256))
    throw new Error(
      `Installed Pe.Tools source manifest at '${manifestPath}' has no archive SHA-256.`,
    );
  const root = await extractArchiveOnce(
    join(host, "src.tar.gz"),
    manifest.sha256,
    join(installedRoot, "cache", "src"),
    ["Pe.Tools.slnx"],
  );
  return { root, sha, dirty: false };
}

function git(root: string, args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}
