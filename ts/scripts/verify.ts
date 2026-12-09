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
 * about 7 of verify's 18 minutes) runs only when one of its inputs differs from the comparison base.
 * A model check's verdict depends only on these files: the models, the runner and its pinned
 * toolchain (tools/kernel-tla), the host-world library models, the SDK fence model the runner reads
 * through the global.json SDK pin, mise.toml's Java (CI runs TLC under it with PE_TLA_USE_JAVA_HOME),
 * and this driver. What still holds: any change to those runs every model and mutant; an unknown
 * base runs them; a candidate branch and --model-checks always run them.
 */
const modelCheckInputs = [
  "ts/tools/kernel-tla/",
  "ts/tools/host-world/models/",
  "global.json",
  "mise.toml",
  "ts/scripts/verify.ts",
];

/** The commit to compare against, or undefined when it cannot be determined. */
function comparisonBase(): string | undefined {
  const head = git("rev-parse", "HEAD");
  const onMain = head !== undefined && git("merge-base", "HEAD", "origin/main") === head;
  if (!onMain) return git("merge-base", "HEAD", "origin/main");
  // On main itself: the push's "before" SHA in CI, else the previous commit.
  const event = process.env.GITHUB_EVENT_PATH;
  const before = event
    ? z.object({ before: z.string().optional() }).safeParse(JSON.parse(readFileSync(event, "utf8")))
        .data?.before
    : undefined;
  if (before && !/^0+$/.test(before) && git("cat-file", "-e", `${before}^{commit}`) !== undefined)
    return before;
  return git("rev-parse", "HEAD~1");
}

function modelChecksReason(): string | undefined {
  if (process.argv.includes("--model-checks")) return "--model-checks";
  const branch = process.env.GITHUB_REF_NAME ?? git("rev-parse", "--abbrev-ref", "HEAD");
  if (branch?.startsWith("candidate/")) return `candidate branch ${branch}`;
  const base = comparisonBase();
  if (!base) return "no comparison base";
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
const steps: Step[] = [
  ["source gate", TS, [process.execPath, "scripts/gate.ts"]],
  // The runner directly, not `pnpm tla`, so ts/package.json is not a model-check input.
  ...(modelChecks
    ? [["TLA+", TS, [process.execPath, "tools/kernel-tla/run-tlc.ts"]] satisfies Step]
    : []),
  // @pe/host test owns kit preparation, including when run outside verify.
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
  [
    "r24",
    ROOT,
    [
      ...(noRestore ? [] : sdkSource),
      "dotnet",
      "build",
      "dotnet/Pe.App/Pe.App.csproj",
      "-c",
      "Debug.R24",
      ...(noRestore ? ["--no-restore"] : []),
      "-v:q",
      "-nologo",
    ],
  ],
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
    shell: shell && bin !== "python",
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
