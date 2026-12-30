import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { takeLane } from "./lane.ts";
import { catalogStage, gateStages } from "./gate.ts";
import { cleanCommit, reportLanding } from "./landing.ts";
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

const TS = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = resolve(TS, "..");
const landing = process.argv.includes("--land");
const label = landing ? "verify:land" : "verify";
if (landing) cleanCommit(ROOT);

await takeLane("suite");

const commit = landing ? cleanCommit(ROOT) : "";
const shell = process.platform === "win32";
const noRestore = process.argv.includes("--no-restore");
const buildLane: [string, ...string[]] = [
  "python",
  resolve(ROOT, "tools/workstation.py"),
  "build-lane",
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
const testScript = ({ path }: { path: string }) =>
  manifest.parse(JSON.parse(readFileSync(resolve(path, "package.json"), "utf8"))).scripts?.test;
const testScripts = new Map(
  packages.flatMap((entry) => {
    const script = testScript(entry);
    return script ? [[entry.name, script] as const] : [];
  }),
);
const tested = [...testScripts.keys()];
const unrun = packages
  .filter(({ name }) => !testScripts.has(name))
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

const testStage = (name: string, cpus: number): Stage => ({
  name: `test ${name}`,
  cwd: TS,
  command: [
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
  cpus,
  summaries: testScripts.get(name)?.split("&&").length,
});

const modelStage = "TLA+";
const modelHash = modelCheckInputHash();
const modelRecord = modelCheckRecord(modelHash);
const modelsPassed =
  !process.argv.includes("--model-checks") &&
  (process.env.PE_MODEL_CHECKS_PASSED === modelHash ||
    (!process.env.CI && existsSync(modelRecord)));
console.log(
  modelsPassed
    ? `== ${label}: TLA+ skipped: these inputs passed before, hash ${modelHash.slice(0, 12)} (force with --model-checks)`
    : `== ${label}: TLA+ runs: no recorded pass for input hash ${modelHash.slice(0, 12)}`,
);

const loopback = "build Pe.Revit.LoopbackHost";
const hostBuild = "build @pe/host for its tests";
const webBuild = "build @pe/web";
const host = resolve(TS, "apps/host");
const built = { PE_HOST_BUILDS: "ready" };
const browserSuite: Stage[] = [
  {
    name: "@pe/host browser suite",
    cwd: host,
    command: ["pnpm", "test:browser"],
    env: built,
    cpus: 6,
    needs: [webBuild, hostBuild],
    after: ["test @pe/host"],
    summaries: 1,
  },
  {
    name: "@pe/proofs browser suite",
    cwd: resolve(TS, "tests/proofs"),
    command: ["pnpm", "test:browser"],
    env: built,
    cpus: 4,
    needs: [webBuild, hostBuild],
    summaries: 1,
  },
];
const stages: Stage[] = [
  {
    name: loopback,
    cwd: ROOT,
    command: [
      ...(noRestore ? ([] as const) : buildLane),
      "dotnet",
      "build",
      "dotnet/Pe.Revit.LoopbackHost/Pe.Revit.LoopbackHost.csproj",
      "-c",
      "Debug.R25",
      ...(noRestore ? ["--no-restore"] : []),
      "-v:q",
      "-nologo",
    ],
    cpus: 2,
  },
  {
    name: hostBuild,
    cwd: host,
    command: ["pnpm", "build:tests"],
    cpus: 2,
    after: [loopback],
  },
  {
    name: webBuild,
    cwd: resolve(TS, "apps/web"),
    command: ["pnpm", "build"],
    env: { PE_WEB_CHECKOUT_HOST: "1" },
    cpus: 4,
  },
  ...(landing ? browserSuite : []),
  {
    ...testStage("@pe/host", 8),
    command: [
      "pnpm",
      "--config.enable-pre-post-scripts=false",
      "--filter",
      "@pe/host",
      "--fail-if-no-match",
      "run",
      "test",
    ],
    env: built,
    needs: [hostBuild],
  },
  testStage("@pe/browser", 2),
  { name: "product boot smoke", cwd: TS, command: ["pnpm", "test:browser:product"], cpus: 2 },
  testStage("@pe/host-core", 4),
  { ...testStage("@pe/proofs", 2), needs: [webBuild, hostBuild] },
  ...gateStages(false),
  ...tested
    .filter((name) => !["@pe/host", "@pe/browser", "@pe/host-core", "@pe/proofs"].includes(name))
    .map((name) => testStage(name, 2)),
  {
    name: "node --test @pe/host scripts",
    cwd: host,
    command: [
      process.execPath,
      "--test",
      "scripts/installed-launchers.test.mjs",
      "scripts/stage-t3-runtime.test.mjs",
    ],
    after: ["test @pe/host"],
    summaries: 1,
  },
  { name: "SDK wire projection", cwd: TS, command: ["pnpm", "codegen:check"] },
  ...["r24", "r25", "r26", ...(landing ? ["Release.R25", "r23"] : [])].map(
    (name): Stage => ({
      name,
      cwd: ROOT,
      command: [
        ...(noRestore ? ([] as const) : buildLane),
        "dotnet",
        "build",
        "Pe.Tools.slnx",
        "-c",
        name.includes(".") ? name : `Debug.${name.toUpperCase()}`,
        ...(noRestore ? ["--no-restore"] : []),
        "-v:q",
        "-nologo",
      ],
      cpus: 2,
      after: [loopback],
    }),
  ),
];
const csharpTests = ["Pe.Shared.Portable.Tests", "Pe.Shared.Tests"];
stages.push(
  ...csharpTests.map(
    (project, at): Stage => ({
      name: `test ${project}`,
      cwd: ROOT,
      command: [
        ...(noRestore ? ([] as const) : buildLane),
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
      summaries: 1,
      after: ["r25", ...csharpTests.slice(0, at).map((earlier) => `test ${earlier}`)],
    }),
  ),
);
const pythonTests = execFileSync("git", ["ls-files", "-z", "--", "tools", ".agents", "examples"], {
  cwd: ROOT,
  encoding: "utf8",
})
  .split("\0")
  .filter((file) => /(?:^|\/)test_[^/]+\.py$/.test(file) && !file.split("/").includes("eval"))
  .sort();
if (!pythonTests.length) throw new Error("no tracked Python test files found");
for (const file of pythonTests)
  stages.push({
    name: `python ${file}`,
    cwd: dirname(resolve(ROOT, file)),
    command: ["python", basename(file)],
  });
if (!modelsPassed)
  stages.push({
    name: modelStage,
    cwd: TS,
    command: [process.execPath, "tools/kernel-tla/run-tlc.ts"],
    cpus: Infinity,
  });

const results = await runStages(
  label,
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
if (landing) process.exitCode = reportLanding(ROOT, commit, stages, results) ? 0 : 1;
else {
  const red = results.filter(({ green }) => !green).map(({ name }) => name);
  console.log(red.length ? `\n== verify: RED: ${red.join(", ")}` : "\n== verify: green");
  process.exitCode = red.length ? 1 : 0;
}
