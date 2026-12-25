import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { takeLane } from "./lane.ts";
import { catalogStage, gateStages } from "./gate.ts";
import { modelCheckInputHash, modelCheckRecord } from "./model-check-inputs.ts";
import { runStages, type Stage } from "./stages.ts";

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

await takeLane("suite");

const TS = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = resolve(TS, "..");
const shell = process.platform === "win32";
const noRestore = process.argv.includes("--no-restore");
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
const packages = z
  .array(z.object({ name: z.string(), path: z.string() }))
  .parse(JSON.parse(listed.stdout))
  .filter(({ name }) => name.startsWith("@pe/") && name !== "@pe/repo-guards");
const hasTestScript = ({ path }: { path: string }) =>
  Boolean(
    manifest.parse(JSON.parse(readFileSync(resolve(path, "package.json"), "utf8"))).scripts?.test,
  );
const tested = packages.filter(hasTestScript).map(({ name }) => name);
const unrun = packages
  .filter((entry) => !hasTestScript(entry))
  .filter(({ path }) => {
    const files = spawnSync(
      "git",
      ["ls-files", "-co", "--exclude-standard", "--", "*.test.ts", "*.test.tsx"],
      { cwd: path, encoding: "utf8" },
    );
    if (files.status !== 0) throw new Error(`git ls-files failed in ${path}: ${files.stderr}`);
    return files.stdout.trim();
  })
  .map(({ name }) => name);
if (unrun.length)
  throw new Error(`test files that never run: add a "test" script to ${unrun.join(", ")}`);
if (!tested.length) throw new Error("no @pe/* package declares a test script");

const testCommand = (name: string): Stage["command"] => [
  "vp",
  "run",
  "--concurrency-limit",
  "1",
  "--no-cache",
  "--filter",
  name,
  "--fail-if-no-match",
  "test",
];

const modelStage = "TLA+";
const modelHash = modelCheckInputHash();
const modelRecord = modelCheckRecord(modelHash);
const modelsPassed =
  !process.argv.includes("--model-checks") &&
  (process.env.PE_MODEL_CHECKS_PASSED === modelHash ||
    (!process.env.CI && existsSync(modelRecord)));
console.log(
  modelsPassed
    ? `== verify: TLA+ skipped: these inputs passed before, hash ${modelHash.slice(0, 12)} (force with --model-checks)`
    : `== verify: TLA+ runs: no recorded pass for input hash ${modelHash.slice(0, 12)}`,
);

const stages: Stage[] = [
  { name: "test @pe/host", cwd: TS, command: testCommand("@pe/host"), cpus: 8 },
  { name: "test @pe/browser", cwd: TS, command: testCommand("@pe/browser"), cpus: 2 },
  { name: "browser", cwd: TS, command: ["pnpm", "test:browser:product"], cpus: 2 },
  { name: "test @pe/host-core", cwd: TS, command: testCommand("@pe/host-core"), cpus: 4 },
  ...gateStages(false),
  ...tested
    .filter((name) => !["@pe/host", "@pe/browser", "@pe/host-core"].includes(name))
    .map((name): Stage => ({ name: `test ${name}`, cwd: TS, command: testCommand(name), cpus: 2 })),
  {
    name: "node --test @pe/host scripts",
    cwd: resolve(TS, "apps/host"),
    command: [
      process.execPath,
      "--test",
      "scripts/installed-launchers.test.mjs",
      "scripts/stage-t3-runtime.test.mjs",
    ],
    after: ["test @pe/host"],
  },
  { name: "SDK wire projection", cwd: TS, command: ["pnpm", "codegen:check"] },
  {
    name: "r24",
    cwd: ROOT,
    command: [
      ...(noRestore ? ([] as const) : sdkSource),
      "dotnet",
      "build",
      "dotnet/Pe.App/Pe.App.csproj",
      "-c",
      "Debug.R24",
      ...(noRestore ? ["--no-restore"] : []),
      "-v:q",
      "-nologo",
    ],
  },
];
const csharpTests = ["Pe.Shared.Portable.Tests", "Pe.Shared.Tests"];
stages.push(
  ...csharpTests.map(
    (project, at): Stage => ({
      name: `test ${project}`,
      cwd: ROOT,
      command: [
        ...(noRestore ? ([] as const) : sdkSource),
        "dotnet",
        "test",
        `dotnet/${project}/${project}.csproj`,
        "-c",
        "Debug.R25",
        ...(noRestore ? ["--no-restore"] : []),
        "-v:q",
        "-nologo",
        "--",
        "RunConfiguration.TreatNoTestsAsError=true",
      ],
      cpus: 2,
      after: csharpTests.slice(0, at).map((earlier) => `test ${earlier}`),
    }),
  ),
);
if (!modelsPassed)
  stages.push({
    name: modelStage,
    cwd: TS,
    command: [process.execPath, "tools/kernel-tla/run-tlc.ts"],
    cpus: Infinity,
  });

const results = await runStages(
  "verify",
  stages.map((stage) => ({
    ...stage,
    env: { PE_VERIFY: "1", ...stage.env },
    after: stage.name === catalogStage ? [] : [catalogStage, ...(stage.after ?? [])],
  })),
);
if (results.some(({ name, green }) => name === modelStage && green)) {
  mkdirSync(dirname(modelRecord), { recursive: true });
  writeFileSync(modelRecord, `${new Date().toISOString()}\n`);
}
const red = results.filter(({ green }) => !green).map(({ name }) => name);
console.log(red.length ? `\n== verify: RED: ${red.join(", ")}` : "\n== verify: green");
process.exitCode = red.length ? 1 : 0;
