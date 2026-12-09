// Runs every tracked test file that gates a case on Windows (`skipIf(process.platform !== "win32")`),
// whole, with its package's Vitest. The Linux cloud check skips these; the Windows installer
// candidate runs this script. Usage from `ts`: node scripts/windows-tests.ts [--list]
import { execFileSync, execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const root = join(import.meta.dirname, "..");
const files = execFileSync(
  "git",
  ["grep", "-lE", String.raw`skipIf\(\s*process\.platform !== "win32"`, "--", "*.test.ts"],
  { cwd: root, encoding: "utf8" },
)
  .split("\n")
  .filter(Boolean)
  .map((path) => join(root, path));
if (files.length === 0) throw new Error("No Windows-gated test files found; the search is stale.");

const byPackage = Map.groupBy(files, (file) => {
  let dir = dirname(file);
  while (!existsSync(join(dir, "package.json"))) dir = dirname(dir);
  return dir;
});

for (const [pkg, tests] of byPackage) {
  // ponytail: one command string, since Windows needs a shell for pnpm.cmd; test paths hold no spaces.
  const command = `pnpm exec vp test run ${tests.map((file) => relative(pkg, file).replaceAll("\\", "/")).join(" ")}`;
  console.log(`> ${relative(root, pkg)}: ${command}`);
  if (!process.argv.includes("--list")) execSync(command, { cwd: pkg, stdio: "inherit" });
}
