import { execFileSync, execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const list = process.argv.includes("--list");
if (!list && process.platform !== "win32") {
  const { emitNeedsAndExit } = await import("../tools/drive/src/fleet.ts");
  emitNeedsAndExit("windows");
}

const root = join(import.meta.dirname, "..");
const repoRoot = dirname(root);
const files = execFileSync(
  "git",
  ["grep", "-lE", String.raw`process\.platform [!=]== "win32"`, "--", "*.test.ts", "*.test.mjs"],
  { cwd: root, encoding: "utf8" },
)
  .split("\n")
  .filter(Boolean)
  .map((path) => join(root, path));

const byPackage = Map.groupBy(files, (file) => {
  let dir = dirname(file);
  while (!existsSync(join(dir, "package.json"))) dir = dirname(dir);
  return dir;
});

const suites: [cwd: string, label: string, command: string][] = [
  [repoRoot, "tools/test_clean.py", "python tools/test_clean.py -v"],
  [repoRoot, "tools/test_workstation.py", "python tools/test_workstation.py -v"],
];
for (const [pkg, tests] of byPackage) {
  const testScript =
    (JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")) as { scripts?: { test?: string } })
      .scripts?.test ?? "";
  const mode = testScript.match(/(?:^|\s)--mode(?:=|\s+)(\S+)/)?.[1];
  const vpRunner = mode ? `pnpm exec vp test run --mode ${mode}` : "pnpm exec vp test run";
  const paths = tests.map((file) => relative(pkg, file).replaceAll("\\", "/"));
  for (const [runner, suffix] of [
    [vpRunner, ".ts"],
    ["node --test", ".mjs"],
  ]) {
    const selected = paths.filter((path) => path.endsWith(suffix));
    if (selected.length)
      suites.push([pkg, `${relative(root, pkg)} (${runner})`, `${runner} ${selected.join(" ")}`]);
  }
}

const failed: string[] = [];
for (const [cwd, label, command] of suites) {
  console.log(`> ${label}: ${command}`);
  if (list) continue;
  try {
    execSync(command, { cwd, stdio: "inherit" });
  } catch {
    failed.push(label);
  }
}
if (failed.length) {
  console.error(`Windows tests failed in: ${failed.join(", ")}`);
  process.exit(1);
}
