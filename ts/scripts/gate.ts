/** Source checkpoint. --fast runs the native catalog build, the command table check, format, syntax lint and Knip. --fmt formats this checkout's changed files. */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import tsrs from "tsrs/package.json" with { type: "json" };

const root = resolve(import.meta.dirname, "..");
const fast = process.argv.includes("--fast");
// --fmt formats the files this checkout changed, and nothing else. It builds its own list because a hand-built one
// once left the checkout: PowerShell split a lone filename into characters, "/" among them, and the formatter
// rewrote files across C:\ for 42 minutes (2026-12-04). No shell, so every path arrives as one argument.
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
  // The ignored native catalog projections every later step resolves; a no-op when current.
  [
    "native catalog",
    resolve(root, "packages/host-contracts"),
    [process.execPath, "scripts/ops-catalog-hash.ts"],
  ],
  // The checked-in command table derives from that catalog; it never drifts silently.
  ["command table", root, [process.execPath, "scripts/refresh-command-table.ts", "--check"]],
  ["format", root, ["vp", "fmt", "--check"]],
  // Compiler diagnostics run below through each package's actual tsconfig, separately from lint.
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
// Locally every step runs so one pass shows every failure; CI stops at the first red (see verify.ts).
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
