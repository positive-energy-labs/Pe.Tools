import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { gitTreeKey, listFiles, runWithTreeCache } from "../src/prepare-cache.ts";

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), "pe-tree-cache-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const write = (rel: string, content: string) => {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
    return full;
  };
  const commit = (message: string) => {
    git("add", "-A");
    git("commit", "--no-gpg-sign", "-qm", message);
  };
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  write(".gitignore", ".artifacts/\ndotnet/out/\n");
  write("Directory.Build.props", "<Project />");
  write("dotnet/App/A.cs", "class A {}");
  write(".agents/skills/s/SKILL.md", "skill");
  write("ts/package.json", "{}");
  write("ts/packages/p/index.ts", "export const p = 1;");
  write("ts/products/d/index.ts", "export const d = 1;");
  write("ts/apps/h/index.ts", "export const h = 1;");
  write("ts/scripts/x.ts", "export const x = 1;");
  write("ts/tests/proofs/sample.proof.ts", "export const t = 1;");
  commit("base");
  return { root, write, commit };
}

test("tree cache skips unchanged and proof-only commits, and rebuilds on watched edits, dirty trees, or changed outputs", () => {
  const { root, write, commit } = makeRepo();
  const out = join(root, "dotnet/out/tool.exe");
  let builds = 0;
  const run = () =>
    runWithTreeCache(
      root,
      "step",
      gitTreeKey(root),
      () => listFiles(join(root, "dotnet/out")),
      () => {
        builds++;
        write("dotnet/out/tool.exe", `v${builds}`);
      },
    );

  expect(run()).toBe("built");
  expect(run()).toBe("skipped");
  expect(builds).toBe(1);

  write("ts/tests/proofs/sample.proof.ts", "export const t = 2;");
  commit("edit proof only");
  expect(run()).toBe("skipped");
  expect(builds).toBe(1);

  for (const [rel, content] of [
    ["dotnet/App/A.cs", "class A { }"],
    ["ts/packages/p/index.ts", "export const p = 2;"],
    ["Directory.Build.props", "<Project> </Project>"],
  ] as const) {
    write(rel, content);
    commit(`edit ${rel}`);
    expect(run(), rel).toBe("built");
    expect(run(), `repeat ${rel}`).toBe("skipped");
  }
  const cleanBuilds = builds;

  const stamp = join(root, ".artifacts/proofs/prepare-cache/step.json");
  rmSync(stamp);
  write("dotnet/App/A.cs", "class A { int x; }");
  expect(gitTreeKey(root)).toBeNull();
  expect(run()).toBe("built");
  expect(existsSync(stamp)).toBe(false);
  expect(run()).toBe("built");

  commit("commit dirty edit");
  expect(run()).toBe("built");
  expect(run()).toBe("skipped");
  expect(builds).toBe(cleanBuilds + 3);

  write("dotnet/out/tool.exe", "tampered");
  expect(run()).toBe("built");
  expect(run()).toBe("skipped");
  expect(existsSync(out)).toBe(true);
});
