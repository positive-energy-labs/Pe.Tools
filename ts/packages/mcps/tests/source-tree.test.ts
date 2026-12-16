import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vite-plus/test";
import { productInstallLayout } from "@pe/host-contracts/contracts";
import { stageSource } from "../../../apps/host/scripts/stage-source.ts";
import { installedSourceTree, peSourceTree } from "../src/pea/source-tree.ts";

const execFileAsync = promisify(execFile);

// A real git checkout staged by the real stage-source.ts into a real install layout.
async function stagedInstall(root: string) {
  const repo = join(root, "repo");
  mkdirSync(join(repo, "ts"), { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true }).trim();
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(repo, "Pe.Tools.slnx"), "<Solution />\n");
  writeFileSync(join(repo, "ts", "demo.ts"), "export const v = 1;\n");
  git("add", "-A");
  git("commit", "-qm", "initial");
  const installedRoot = join(root, "install");
  const host = dirname(join(installedRoot, productInstallLayout["VersionedApp:host"]));
  const { commit, sha256 } = await stageSource(repo, host);
  return { installedRoot, host, commit, sha256 };
}

test("installed source extracts once, then serves the same tree; identity and digest are enforced", async () => {
  const root = mkdtempSync(join(tmpdir(), "pe-source-tree-"));
  try {
    const { installedRoot, host, commit, sha256 } = await stagedInstall(root);
    expect(readdirSync(host).sort()).toEqual(["src-manifest.json", "src.tar.gz"]);

    await expect(installedSourceTree(installedRoot, "0".repeat(40))).rejects.toThrow(
      /does not match/,
    );
    const archive = join(host, "src.tar.gz");
    const bytes = readFileSync(archive);
    writeFileSync(archive, Buffer.concat([bytes, Buffer.from("tampered")]));
    await expect(installedSourceTree(installedRoot, commit)).rejects.toThrow(/expected/);
    expect(existsSync(join(installedRoot, "cache", "src", sha256))).toBe(false);
    writeFileSync(archive, bytes);

    const cold = await installedSourceTree(installedRoot, commit);
    expect(cold).toEqual({
      root: join(installedRoot, "cache", "src", sha256),
      sha: commit,
      dirty: false,
    });
    expect(readFileSync(join(cold.root, "ts", "demo.ts"), "utf8")).toBe("export const v = 1;\n");
    writeFileSync(join(cold.root, "warm-sentinel"), "kept");
    expect(await installedSourceTree(installedRoot, commit)).toEqual(cold);
    expect(readFileSync(join(cold.root, "warm-sentinel"), "utf8")).toBe("kept");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("concurrent cold lookups across processes publish one complete tree and leave no temp", async () => {
  const root = mkdtempSync(join(tmpdir(), "pe-source-tree-race-"));
  try {
    const { installedRoot, commit, sha256 } = await stagedInstall(root);
    const url = pathToFileURL(resolve(import.meta.dirname, "../src/pea/source-tree.ts")).href;
    const script = `const { installedSourceTree } = await import(${JSON.stringify(url)});
      process.stdout.write((await installedSourceTree(process.argv[1], process.argv[2])).root);`;
    const roots = await Promise.all(
      Array.from({ length: 4 }, () =>
        execFileAsync(
          process.execPath,
          ["--input-type=module", "-e", script, installedRoot, commit],
          {
            windowsHide: true,
          },
        ).then((child) => child.stdout),
      ),
    );
    expect(new Set(roots)).toEqual(new Set([join(installedRoot, "cache", "src", sha256)]));
    expect(readdirSync(join(installedRoot, "cache", "src"))).toEqual([sha256]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("dev lane peSourceTree preserves checkout root, HEAD sha, and dirty reporting", async () => {
  const tree = await peSourceTree();
  expect(existsSync(join(tree.root, "Pe.Tools.slnx"))).toBe(true);
  expect(tree.sha).toMatch(/^[0-9a-f]{40}$/);
  expect(typeof tree.dirty).toBe("boolean");
});
