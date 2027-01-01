import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const DIRS = new Set([
  "dotnet",
  ".agents",
  "ts/packages",
  "ts/products",
  "ts/apps",
  "ts/scripts",
  "ts/patches",
]);
const norm = (path: string) => path.replaceAll("\\", "/");
const watched = (path: string) =>
  !path.includes("/") ||
  /^ts\/[^/]+$/.test(path) ||
  [...DIRS].some((d) => path === d || path.startsWith(`${d}/`));

function git(root: string, args: readonly string[]): string | null {
  try {
    return execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

export function gitTreeKey(root: string): string | null {
  const status = git(root, ["status", "--porcelain", "-z", "--untracked-files=normal"]);
  if (status === null) return null;
  for (let i = 0, rows = status.split("\0").filter(Boolean); i < rows.length; i++) {
    const row = rows[i]!;
    if (watched(row.slice(3)) || ((row[0] === "R" || row[0] === "C") && watched(rows[++i] ?? "")))
      return null;
  }
  const top = git(root, ["ls-tree", "HEAD"]);
  const tsTop = git(root, ["ls-tree", "HEAD", "ts/"]);
  if (top === null || tsTop === null) return null;
  const lines = `${top}\n${tsTop}`
    .split("\n")
    .filter((l) => {
      const [meta, p] = l.split("\t");
      return Boolean(p && (meta?.split(" ")[1] === "blob" || DIRS.has(p)));
    })
    .sort();
  return lines.length
    ? createHash("sha256")
        .update(`${process.platform}\0${process.arch}\0${lines.join("\n")}`)
        .digest("hex")
    : null;
}

export function listFiles(dir: string, pred: (name: string) => boolean = () => true): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? listFiles(join(dir, e.name), pred)
      : e.isFile() && pred(e.name)
        ? [join(dir, e.name)]
        : [],
  );
}

function hashOutputs(root: string, files: readonly string[]): string | null {
  const h = createHash("sha256");
  for (const rel of files) {
    const full = join(root, rel);
    if (!statSync(full, { throwIfNoEntry: false })?.isFile()) return null;
    h.update(rel).update("\0").update(readFileSync(full)).update("\0");
  }
  return h.digest("hex");
}

export function runWithTreeCache(
  root: string,
  name: string,
  treeKey: string | null,
  collectOutputs: () => string[],
  build: () => void,
): "built" | "skipped" {
  const rels = () => [...new Set(collectOutputs().map((p) => norm(relative(root, p))))].sort();
  const stamp = join(root, ".artifacts", "proofs", "prepare-cache", `${name}.json`);
  if (treeKey && statSync(stamp, { throwIfNoEntry: false })?.isFile()) {
    try {
      const saved = JSON.parse(readFileSync(stamp, "utf8")) as {
        treeKey: string;
        outputs: string[];
        outputHash: string;
      };
      const outputs = rels();
      if (
        saved.treeKey === treeKey &&
        outputs.length &&
        JSON.stringify(outputs) === JSON.stringify(saved.outputs) &&
        hashOutputs(root, outputs) === saved.outputHash
      )
        return "skipped";
    } catch {}
  }
  build();
  if (treeKey && gitTreeKey(root) === treeKey) {
    const outputs = rels();
    const outputHash = outputs.length ? hashOutputs(root, outputs) : null;
    if (outputHash) {
      mkdirSync(dirname(stamp), { recursive: true });
      writeFileSync(stamp, JSON.stringify({ treeKey, outputs, outputHash }));
    }
  }
  return "built";
}
