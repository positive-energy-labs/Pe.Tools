/**
 * Comprehensive checkpoint. gate.ts owns source checks and builds the native catalog projections.
 * Locally every stage runs even after a red one and the verdict lists them all, because an
 * integrator repairing a baseline wants every failure in one run. In CI (`CI` set) the run stops at
 * the first red stage: nobody reads the later stages of a red push, and they cost minutes.
 *
 * Flags: --no-restore skips the SDK restore wrapper; --model-checks runs the TLA+ stage even when
 * its inputs did not change.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { modelCheckInputHash, modelCheckInputs } from "./model-check-inputs.ts";

// Browser tests open visible windows. A Linux machine with no display (a server, CI) runs the whole
// check under a virtual one, so no caller has to remember to.
if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
  const wrapped = spawnSync(
    "xvfb-run",
    ["-a", process.execPath, ...process.execArgv, ...process.argv.slice(1)],
    { stdio: "inherit" },
  );
  if (wrapped.error)
    throw new Error("No display and no xvfb-run: sudo apt-get install -y xvfb", {
      cause: wrapped.error,
    });
  process.exit(wrapped.status ?? 1);
}

const TS = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = resolve(TS, "..");
const shell = process.platform === "win32";
const noRestore = process.argv.includes("--no-restore");
const stopAtFirstRed = Boolean(process.env.CI);
const sdkSource: [string, ...string[]] = [
  "python",
  resolve(ROOT, "tools/workstation.py"),
  "with-sdk-source",
  "--",
];

// One `vp run` per package: a single run over `@pe/*` schedules no further package after a red one.
const listed = spawnSync("pnpm", ["-r", "list", "--depth", "-1", "--json"], {
  cwd: TS,
  shell,
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
});
if (listed.status !== 0) throw new Error(`pnpm -r list failed: ${listed.stderr}`);
const manifest = z.object({ scripts: z.object({ test: z.string().optional() }).optional() });
const tested = z
  .array(z.object({ name: z.string(), path: z.string() }))
  .parse(JSON.parse(listed.stdout))
  // The source gate runs the repo guards.
  .filter(({ name }) => name.startsWith("@pe/") && name !== "@pe/repo-guards")
  .filter(
    ({ path }) =>
      manifest.parse(JSON.parse(readFileSync(resolve(path, "package.json"), "utf8"))).scripts?.test,
  )
  .map(({ name }) => name);
if (!tested.length) throw new Error("no @pe/* package declares a test script");

const git = (...args: string[]) => {
  const r = spawnSync("git", args, { cwd: ROOT, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : undefined;
};

/**
 * Exception to "the full check runs everything": the TLA+ stage (model checks and their mutants,
 * 725 of 1,912 s in a full local run on 2026-12-08) runs only when its inputs may not have passed
 * yet. A model check's verdict depends only on the files in model-check-inputs.ts. What still holds:
 * - In CI the stage always runs unless the workflow's cache says these exact inputs already passed
 *   (PE_MODEL_CHECKS_PASSED equals the current input hash). History is not trusted in CI: a manual
 *   run, a force push or a replaced waiting run leaves no commit range that covers every landing.
 * - Locally it runs when any input differs from the merge-base with origin/main, including
 *   uncommitted and untracked files, and whenever there is no such base (HEAD is that merge-base).
 * - A candidate branch and --model-checks always run it.
 */
function modelChecksReason(): string | undefined {
  if (process.argv.includes("--model-checks")) return "--model-checks";
  const branch = process.env.GITHUB_REF_NAME ?? git("rev-parse", "--abbrev-ref", "HEAD");
  if (branch?.startsWith("candidate/")) return `candidate branch ${branch}`;
  if (process.env.CI) {
    const hash = modelCheckInputHash();
    if (process.env.PE_MODEL_CHECKS_PASSED !== hash)
      return "CI, and no cache record that these inputs passed";
    console.log(
      `== verify: TLA+ skipped: the cache records a pass for input hash ${hash.slice(0, 12)} (force with --model-checks)`,
    );
    return undefined;
  }
  const head = git("rev-parse", "HEAD");
  const base = git("merge-base", "HEAD", "origin/main");
  if (!base || base === head) return "no comparison base (HEAD is the merge-base with origin/main)";
  // Against the working tree, so an uncommitted model edit counts too.
  const changed = git("diff", "--name-only", base, "--", ...modelCheckInputs);
  const untracked = git("ls-files", "--others", "--exclude-standard", "--", ...modelCheckInputs);
  if (changed === undefined || untracked === undefined) return "git diff failed";
  const files = [...changed.split("\n"), ...untracked.split("\n")].filter(Boolean);
  if (files.length) return `${files.length} input(s) changed since ${base.slice(0, 12)}`;
  console.log(
    `== verify: TLA+ skipped: no model-check input changed since ${base.slice(0, 12)} (force with --model-checks)`,
  );
  return undefined;
}
const modelChecks = modelChecksReason();
if (modelChecks) console.log(`== verify: TLA+ runs: ${modelChecks}`);

type Step = [name: string, cwd: string, cmd: [string, ...string[]]];

function dotnetBuild(name: string, project: string, configuration: string): Step {
  return [
    name,
    ROOT,
    [
      ...(noRestore ? [] : sdkSource),
      "dotnet",
      "build",
      project,
      "-c",
      configuration,
      ...(noRestore ? ["--no-restore"] : []),
      "-v:q",
      "-nologo",
    ],
  ];
}

const steps: Step[] = [
  ["source gate", TS, [process.execPath, "scripts/gate.ts"]],
  // The runner directly, not `pnpm tla`, so ts/package.json is not a model-check input.
  ...(modelChecks
    ? [["TLA+", TS, [process.execPath, "tools/kernel-tla/run-tlc.ts"]] satisfies Step]
    : []),
  // Host integration tests launch this Release executable from the checkout.
  dotnetBuild("space runner", "dotnet/Pe.Space.Runner/Pe.Space.Runner.csproj", "Release"),
  // Host tests prepare the Pages bundle (globalSetup) and the plugin (pretest).
  // One package at a time and uncached: parallel suites starve each other (a 0.1 s test took 5 s
  // and tripped its timeout), and with the task cache on, `vp run` sat idle with no children
  // after the host suite finished (observed solo: 2+ min, until killed) while the same run
  // with --no-cache exits at once. A test verdict must never be replayed from a cache either.
  ...tested.map(
    (name): Step => [
      `test ${name}`,
      TS,
      [
        "vp",
        "run",
        "--concurrency-limit",
        "1",
        "--no-cache",
        "--filter",
        name,
        "--fail-if-no-match",
        "test",
      ],
    ],
  ),
  ["SDK wire projection", TS, ["pnpm", "codegen:check"]],
  ["browser", TS, ["pnpm", "test:browser:product"]],
  dotnetBuild("r24", "dotnet/Pe.App/Pe.App.csproj", "Debug.R24"),
];

const failures: string[] = [];
for (const [index, [name, cwd, [bin, ...args]]] of steps.entries()) {
  if (stopAtFirstRed && failures.length) {
    const rest = steps.slice(index).map(([skipped]) => skipped);
    console.log(`\n== verify: CI stops at the first red; not run: ${rest.join(", ")}`);
    break;
  }
  const started = Date.now();
  console.log(`\n== verify: ${name}  (${[bin, ...args].join(" ")})`);
  // PE_VERIFY marks the full check for the guards that run only there (product-removed).
  const r = spawnSync(bin, args, {
    cwd,
    stdio: "inherit",
    // node runs without a shell: cmd.exe splits a node.exe path that has spaces.
    shell: shell && bin !== "python" && bin !== process.execPath,
    env: { ...process.env, PE_VERIFY: "1" },
  });
  if (r.error) console.error(r.error);
  const seconds = ((Date.now() - started) / 1000).toFixed(0);
  if (r.status !== 0) failures.push(name);
  console.log(
    r.status === 0
      ? `== verify: ${name} green in ${seconds}s`
      : `== verify: ${name} RED after ${seconds}s (exit ${r.status})`,
  );
}
console.log(failures.length ? `\n== verify: RED: ${failures.join(", ")}` : "\n== verify: green");
process.exitCode = failures.length ? 1 : 0;
