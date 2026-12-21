// Shared by source-tree.ts, stage-t3-runtime.mjs and the installed T3 bootstrapper (copied beside
// it), so it stays erasable TypeScript over node: builtins only.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
type Archive = string | ((file: string) => Promise<void>);
const complete = (files: readonly string[]) => (dir: string) =>
  files.every((file) => fs.lstatSync(join(dir, file), { throwIfNoEntry: false })?.isFile());

// Check each directory before descending. Lazy modules must be ordinary private files too.
export function validateRuntimeTree(tree: string) {
  function visit(path: string) {
    const stat = fs.lstatSync(path);
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(path)) visit(join(path, name));
    } else assert(stat.isFile() && stat.nlink === 1, `Non-portable T3 runtime entry: ${path}`);
  }
  assert(fs.lstatSync(tree).isDirectory(), `Non-portable T3 runtime entry: ${tree}`);
  // Required files establish completeness separately, so a missing managed folder is repairable.
  for (const name of fs.readdirSync(tree)) {
    assert(
      ["dist", "node_modules", "resource-monitor"].includes(name),
      `Unexpected T3 entry: ${name}`,
    );
    visit(join(tree, name));
  }
}

// Each digest has one stable SQLite reader/writer lock outside the tree. Never unlink it.
const stamp = (tree: string) => join(tree, "dist", ".pe-runtime");
function openLock(tree: string) {
  const path = tree + ".lock";
  const existing = fs.lstatSync(tree, { throwIfNoEntry: false });
  const file = fs.lstatSync(path, { throwIfNoEntry: false });
  if (file ? !file.isFile() || file.nlink !== 1 || file.size : existing)
    throw Error(`Invalid T3 lock: ${path}`);
  return new DatabaseSync(path);
}

function owned(tree: string, digest: string) {
  validateRuntimeTree(tree);
  return fs.lstatSync(stamp(tree)).isFile() && fs.readFileSync(stamp(tree), "utf8") === digest;
}

async function prune(root: string, current: string, ready: (tree: string) => boolean) {
  for (const digest of fs.readdirSync(root)) {
    if (digest === current || !/^[a-f0-9]{64}$/.test(digest)) continue;
    const tree = join(root, digest);
    try {
      using lock = openLock(tree);
      lock.exec("BEGIN EXCLUSIVE");
      if (!owned(tree, digest) || !ready(tree)) continue;
      const retired = join(root, ".prune-" + crypto.randomUUID());
      fs.renameSync(tree, retired);
      await rm(retired, { recursive: true });
    } catch {
      // Busy, damaged or unverifiable. Never fall back to deleting the public path.
    }
  }
}

export async function useT3Runtime(
  cache: string,
  sha256: string,
  required: readonly string[],
  archive?: Archive,
) {
  const digest = sha256.toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(digest) || !required.length) throw Error("Invalid archive pin");
  const root = join(cache, "managed");
  const tree = join(root, digest);
  const legacy = join(cache, digest);
  let directory = tree;
  const ready = complete(required);
  for (const path of [dirname(cache), cache, root]) {
    await mkdir(path, { recursive: true });
    if (!fs.lstatSync(path).isDirectory()) throw Error(`Invalid T3 cache: ${path}`);
  }
  const lock = openLock(tree);
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        lock.exec("BEGIN; SELECT 1 FROM sqlite_schema");
        if (fs.lstatSync(tree, { throwIfNoEntry: false })) {
          if (!owned(tree, digest)) throw Error(`Unmanaged T3 runtime: ${tree}`);
          if (ready(tree)) break;
        } else if (fs.lstatSync(legacy, { throwIfNoEntry: false })) {
          // Old launchers take no lease. Reuse their published tree read-only, never repair or prune it.
          validateRuntimeTree(legacy);
          if (!ready(legacy)) throw Error(`Incomplete T3 runtime: ${legacy}`);
          directory = legacy;
          break;
        }
        if (!archive) throw Error(`Prepared T3 runtime unavailable: ${tree}`);
        lock.exec("ROLLBACK; BEGIN EXCLUSIVE");
      } catch (error) {
        if (lock.isTransaction) lock.exec("ROLLBACK");
        if ((error as { errcode?: number }).errcode !== 5 || attempt >= 1200) throw error;
        await sleep(250);
        continue;
      }
      await extractArchiveOnce(archive, digest, root, required, (dir) => {
        validateRuntimeTree(dir);
        fs.writeFileSync(stamp(dir), digest, { flag: "wx" });
      });
      lock.exec("ROLLBACK"); // COMMIT would initialize a database in the empty lock file.
    }
    // Keep the shared transaction through lazy imports. OS locks also release on a crash.
    process.once("exit", () => lock.close());
  } catch (error) {
    lock.close();
    throw error;
  }
  // Only an installed launch establishes that an older installed pin is obsolete.
  if (typeof archive === "string") await prune(root, digest, ready).catch(() => {});
  return directory;
}

// Git Bash puts GNU tar first on PATH, which reads `C:` as a remote host; prefer the Windows system tar.
export function systemTar(): string {
  if (process.platform !== "win32") return "tar";
  const system = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  return fs.existsSync(system) ? system : "tar";
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * Extract a SHA-256-pinned .tar.gz once into `<cacheRoot>/<sha256>` and return that directory.
 * The tree is published by one rename of a complete temp directory, so a crash leaves only a
 * `.x-*` temp. Leave other versions in place for running processes that import files lazily.
 */
export async function extractArchiveOnce(
  source: Archive,
  sha256: string,
  cacheRoot: string,
  required: readonly string[],
  beforePublish?: (dir: string) => void,
): Promise<string> {
  if (!/^[a-f0-9]{64}$/i.test(sha256) || !required.length) throw new Error("Invalid archive pin");
  const target = join(cacheRoot, sha256.toLowerCase());
  const ready = complete(required);
  if (ready(target)) return target;
  await mkdir(cacheRoot, { recursive: true });
  const temp = await mkdtemp(join(cacheRoot, ".x-"));
  const tree = join(temp, "tree");
  try {
    const archive = typeof source === "string" ? source : join(temp, "archive.tar.gz");
    if (typeof source !== "string") await source(archive);
    const actual = await sha256File(archive);
    if (actual !== sha256.toLowerCase())
      throw new Error(`Archive '${archive}' has SHA-256 ${actual}, expected ${sha256}.`);
    await mkdir(tree);
    await run(systemTar(), ["-xzf", resolve(archive)], { cwd: tree, windowsHide: true });
    if (!ready(tree)) throw new Error(`Archive '${archive}' is missing required files.`);
    beforePublish?.(tree);
    // Retire a damaged tree only after verifying its replacement. Windows can briefly
    // hold freshly extracted binaries open, so allow a bounded retry for rename.
    for (let attempt = 0; ; attempt++) {
      try {
        if (fs.existsSync(target)) {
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
