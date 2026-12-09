// Runs every tracked test file that branches on Windows (`process.platform` compared with "win32":
// a `skipIf` gate or an inline Windows-only assertion), whole, with its package's Vitest. The Linux
// cloud check skips these; the Windows installer candidate runs this script.
// Usage from `ts`: node scripts/windows-tests.ts [--list]
import { execFileSync, execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const list = process.argv.includes("--list");
// Off Windows every gated case would skip and the run would pass having proved nothing.
if (!list && process.platform !== "win32") throw new Error("Windows only; use --list elsewhere.");

const root = join(import.meta.dirname, "..");
// git grep exits 1 on no match, so an empty selection throws here.
const files = execFileSync(
  "git",
  ["grep", "-lE", String.raw`process\.platform [!=]== "win32"`, "--", "*.test.ts"],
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
  // ponytail: one command string, since Windows needs a shell for pnpm.cmd; test paths hold no spaces.
  const command = `pnpm exec vp test run ${tests.map((file) => relative(pkg, file).replaceAll("\\", "/")).join(" ")}`;
  console.log(`> ${relative(root, pkg)}: ${command}`);
  if (list) continue;
  // Every package runs even after a red one, so one installer build reports them all.
  try {
    execSync(command, { cwd: pkg, stdio: "inherit" });
  } catch {
    failed.push(relative(root, pkg));
  }
}
if (failed.length) {
  console.error(`Windows tests failed in: ${failed.join(", ")}`);
  process.exit(1);
}
