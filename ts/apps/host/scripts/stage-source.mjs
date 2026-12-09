import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Git Bash puts GNU tar first on PATH, which reads `C:` as a remote host; prefer the Windows system tar.
function tarBinary() {
  if (process.platform !== "win32") return "tar";
  const system = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  return existsSync(system) ? system : "tar";
}

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..", "..");
const payload = join(here, "..", "dist-installed");
const source = join(payload, "src");
const manifest = join(payload, "src-manifest.json");
const commit = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: repo,
  encoding: "utf8",
}).trim();
if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`source staging: invalid HEAD '${commit}'`);

const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=normal"], {
  cwd: repo,
  encoding: "utf8",
}).trim();
if (dirty) throw new Error(`source staging requires a clean checkout:\n${dirty}`);

rmSync(source, { recursive: true, force: true });
mkdirSync(source, { recursive: true });
// The archive streams through memory into tar; the tree is ~22 MB, so no scratch file is needed.
const archive = execFileSync("git", ["archive", "--format=tar", commit], {
  cwd: repo,
  maxBuffer: 1 << 30,
});
// cwd, not -C: GNU tar (Git Bash) reads a drive letter in -C as a remote host; Windows tar does not.
execFileSync(tarBinary(), ["-xf", "-"], { cwd: source, input: archive });
if (!existsSync(join(source, "Pe.Tools.slnx")))
  throw new Error("source staging: extracted archive has no Pe.Tools.slnx");
writeFileSync(manifest, `${JSON.stringify({ commit }, null, 2)}\n`);
console.log(`staged tracked source ${commit} -> ${source}`);
