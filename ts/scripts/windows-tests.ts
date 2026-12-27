import { execFileSync, execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const list = process.argv.includes("--list");
if (!list && process.platform !== "win32") throw new Error("Windows only; use --list elsewhere.");

const root = join(import.meta.dirname, "..");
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

const failed: string[] = [];
for (const [pkg, tests] of byPackage) {
  const paths = tests.map((file) => relative(pkg, file).replaceAll("\\", "/"));
  for (const [runner, suffix] of [
    ["pnpm exec vp test run", ".ts"],
    ["node --test", ".mjs"],
  ]) {
    const selected = paths.filter((path) => path.endsWith(suffix));
    if (!selected.length) continue;
    const command = `${runner} ${selected.join(" ")}`;
    console.log(`> ${relative(root, pkg)}: ${command}`);
    if (list) continue;
    try {
      execSync(command, { cwd: pkg, stdio: "inherit" });
    } catch {
      failed.push(`${relative(root, pkg)} (${runner})`);
    }
  }
}
if (failed.length) {
  console.error(`Windows tests failed in: ${failed.join(", ")}`);
  process.exit(1);
}
