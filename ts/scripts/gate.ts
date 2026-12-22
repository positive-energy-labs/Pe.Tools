import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import tsrs from "tsrs/package.json" with { type: "json" };

const root = resolve(import.meta.dirname, "..");
const fast = process.argv.includes("--fast");
if (process.argv.includes("--fmt")) {
  const checkout = resolve(root, "..");
  const git = (...args: string[]) => {
    const out = spawnSync("git", ["-C", checkout, ...args], { encoding: "utf8" });
    if (out.status !== 0) throw new Error(`git ${args[0]} failed: ${out.stderr}`);
    return out.stdout.split("\0").filter(Boolean);
  };
  const files = [
    ...git("diff", "--name-only", "-z", "--diff-filter=ACMR", "HEAD"),
    ...git("ls-files", "-z", "--others", "--exclude-standard"),
  ]
    .map((name) => resolve(checkout, name))
    .filter(
      (file) => file.startsWith(root + sep) && lstatSync(file, { throwIfNoEntry: false })?.isFile(),
    );
  if (files.length) {
    const vp = resolve(root, "node_modules/vite-plus/bin/vp");
    const done = spawnSync(process.execPath, [vp, "fmt", ...files], {
      cwd: root,
      stdio: "inherit",
    });
    process.exitCode = done.status ?? 1;
  } else console.log("gate --fmt: no changed files under ts");
  process.exit();
}
type Step = [name: string, cwd: string, command: [string, ...string[]], env?: NodeJS.ProcessEnv];
const steps: Step[] = [
  [
    "native catalog",
    resolve(root, "packages/host-contracts"),
    [process.execPath, "scripts/ops-catalog-hash.ts"],
  ],
  ["command table", root, [process.execPath, "scripts/refresh-command-table.ts", "--check"]],
  ["format", root, ["vp", "fmt", "--check"]],
  [
    "lint",
    root,
    fast ? ["vp", "lint"] : ["vp", "lint", "--type-aware"],
    fast ? { PE_GATE_FAST: "1" } : undefined,
  ],
  ["knip", root, ["vp", "exec", "knip", "--no-progress"], { PE_KNIP: "1" }],
];
if (!fast) steps.push(...fullChecks());

function fullChecks(): Step[] {
  const compiler = fileURLToPath(new URL(tsrs.bin.tsrs, import.meta.resolve("tsrs/package.json")));
  const checks: Step[] = [];
  for (const folder of ["apps", "packages", "tests"])
    for (const name of readdirSync(resolve(root, folder)).sort()) {
      const cwd = resolve(root, folder, name);
      if (existsSync(resolve(cwd, "tsconfig.json")))
        checks.push([
          `types ${folder}/${name}`,
          cwd,
          [process.execPath, compiler, "--noEmit", "--singleThreaded"],
        ]);
    }
  checks.push(
    ["neutral bundle", root, [process.execPath, "scripts/check-neutral-bundle.ts"]],
    [
      "do-sqlite compat",
      resolve(root, "packages/host-core"),
      [process.execPath, compiler, "--noEmit", "--singleThreaded", "-p", "tsconfig.do-compat.json"],
    ],
    [
      "route links C#",
      resolve(root, "packages/host-contracts"),
      [process.execPath, "scripts/route-links-cs.ts", "--check"],
    ],
    [
      "Page projection",
      resolve(root, "apps/host"),
      [process.execPath, "scripts/snowdon-tour-page.mjs", "--check"],
    ],
    ["repo guards", resolve(root, "tests/repo-guards"), ["vp", "test", "run"]],
  );
  return checks;
}
const failures: string[] = [];
for (const [index, [name, cwd, [bin, ...args], env]] of steps.entries()) {
  if (process.env.CI && failures.length) {
    console.log(
      `== gate: CI stops at the first red; not run: ${steps
        .slice(index)
        .map(([skipped]) => skipped)
        .join(", ")}`,
    );
    break;
  }
  const started = Date.now();
  console.log(`\n== gate: ${name} (${[bin, ...args].join(" ")})`);
  const result = spawnSync(bin, args, {
    cwd,
    stdio: "inherit",
    shell: process.platform === "win32" && bin !== process.execPath,
    env: env && { ...process.env, ...env },
  });
  if (result.error) console.error(result.error);
  if (result.status !== 0) failures.push(name);
  console.log(
    `== gate: ${name} ${result.status === 0 ? "GREEN" : "RED"} in ${((Date.now() - started) / 1000).toFixed(1)}s`,
  );
}
console.log(failures.length ? `Gate RED: ${failures.join(", ")}` : "Gate GREEN");
process.exitCode = failures.length ? 1 : 0;
