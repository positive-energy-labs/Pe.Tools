/** Source checkpoint. --fast runs format, syntax lint, Knip and the catalog hash. */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import tsrs from "tsrs/package.json" with { type: "json" };

const root = resolve(import.meta.dirname, "..");
const fast = process.argv.includes("--fast");
type Step = [name: string, cwd: string, command: [string, ...string[]], env?: NodeJS.ProcessEnv];
const steps: Step[] = [
  ["format", root, ["python", "../tools/format.py", "vp", "--check", "--allow-directory", "."]],
  // Compiler diagnostics run below through each package's actual tsconfig, separately from lint.
  [
    "lint",
    root,
    fast ? ["vp", "lint"] : ["vp", "lint", "--type-aware"],
    fast ? { PE_GATE_FAST: "1" } : undefined,
  ],
  ["knip", root, ["vp", "exec", "knip", "--no-progress"], { PE_KNIP: "1" }],
  [
    "catalog source hash",
    resolve(root, "packages/host-contracts"),
    [process.execPath, "scripts/ops-catalog-hash.ts"],
  ],
];
if (!fast) steps.push(...fullChecks());

function fullChecks(): Step[] {
  const compiler = fileURLToPath(new URL(tsrs.bin.tsrs, import.meta.resolve("tsrs/package.json")));
  const checks: Step[] = [
    // The host compiler imports the ignored closure files on a fresh checkout.
    [
      "source closures",
      resolve(root, "apps/web"),
      [process.execPath, "scripts/route-graphs.ts", "--builtin-closure-only"],
    ],
  ];
  for (const folder of ["apps", "packages", "tests"])
    for (const name of readdirSync(resolve(root, folder)).sort()) {
      const cwd = resolve(root, folder, name);
      if (existsSync(resolve(cwd, "tsconfig.json")))
        // tsrs is the Rust port of the TypeScript 7 compiler: a tenth of tsc 6's time, a third of its memory.
        // One thread, because twenty agents share this desk.
        checks.push([
          `types ${folder}/${name}`,
          cwd,
          [process.execPath, compiler, "--noEmit", "--singleThreaded"],
        ]);
    }
  checks.push(
    // Every route projection, PeRoutes.generated.cs (route-links-cs.ts) included.
    [
      "route projections",
      resolve(root, "apps/web"),
      [process.execPath, "scripts/route-graphs.ts", "--check"],
    ],
    [
      "Page projection",
      resolve(root, "packages/kit"),
      [process.execPath, "scripts/page.mjs", "--check"],
    ],
    ["repo guards", resolve(root, "tests/repo-guards"), ["vp", "test", "run"]],
  );
  return checks;
}
const failures: string[] = [];
for (const [name, cwd, [bin, ...args], env] of steps) {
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
