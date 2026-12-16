// Shared by source-tree.ts, stage-t3-runtime.mjs and the installed T3 bootstrapper (copied beside
// it), so it stays erasable TypeScript over node: builtins only.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);

// Git Bash puts GNU tar first on PATH, which reads `C:` as a remote host; prefer the Windows system tar.
export function systemTar(): string {
  if (process.platform !== "win32") return "tar";
  const system = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  return existsSync(system) ? system : "tar";
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * Extract a SHA-256-pinned .tar.gz once into `<cacheRoot>/<sha256>` and return that directory.
 * The tree is published by one rename of a complete temp directory, so a crash leaves only a
 * `.x-*` temp. Leave other versions in place for running processes that import files lazily.
 */
export async function extractArchiveOnce(
  archive: string,
  sha256: string,
  cacheRoot: string,
  required: readonly string[],
): Promise<string> {
  if (!/^[a-f0-9]{64}$/i.test(sha256) || !required.length) throw new Error("Invalid archive pin");
  const target = join(cacheRoot, sha256.toLowerCase());
  const ready = (dir: string) => required.every((path) => existsSync(join(dir, path)));
  if (ready(target)) return target;
  const actual = await sha256File(archive);
  if (actual !== sha256.toLowerCase())
    throw new Error(`Archive '${archive}' has SHA-256 ${actual}, expected ${sha256}.`);
  await mkdir(cacheRoot, { recursive: true });
  const temp = await mkdtemp(join(cacheRoot, ".x-"));
  const tree = join(temp, "tree");
  try {
    await mkdir(tree);
    await run(systemTar(), ["-xzf", resolve(archive)], { cwd: tree, windowsHide: true });
    if (!ready(tree)) throw new Error(`Archive '${archive}' is missing required files.`);
    // Retire a damaged tree only after verifying its replacement. Windows can briefly
    // hold freshly extracted binaries open, so allow a bounded retry for rename.
    for (let attempt = 0; ; attempt++) {
      try {
        if (existsSync(target)) {
          if (ready(target)) return target;
          await rename(target, join(temp, "incomplete"));
        }
        await rename(tree, target);
        return target;
      } catch (error) {
        if (ready(target)) return target;
        const code = (error as NodeJS.ErrnoException).code ?? "";
        if (attempt >= 40 || !["EPERM", "EACCES", "EBUSY", "ENOENT"].includes(code)) throw error;
        await sleep(250);
      }
    }
  } finally {
    await rm(temp, { recursive: true, force: true }).catch(() => {});
  }
}
