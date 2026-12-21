import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { modelCheckInputHash, modelCheckInputs } from "./model-check-inputs.ts";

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
  ...(modelChecks
    ? [["TLA+", TS, [process.execPath, "tools/kernel-tla/run-tlc.ts"]] satisfies Step]
    : []),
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
  const r = spawnSync(bin, args, {
    cwd,
    stdio: "inherit",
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
