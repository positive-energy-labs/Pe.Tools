import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import tsrs from "tsrs/package.json" with { type: "json" };
import { takeLane } from "./lane.ts";
import { runStages, type Stage } from "./stages.ts";

const root = resolve(import.meta.dirname, "..");

function formatChanged() {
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
}

export const catalogStage = "API index";
export function gateStages(fast: boolean): Stage[] {
  const guards: Stage = {
    name: "repo guards",
    cwd: resolve(root, "tests/repo-guards"),
    command: ["vp", "test", "run"],
    cpus: 4,
    summaries: 1,
  };
  const stages: Stage[] = [
    {
      name: "lint",
      cwd: root,
      command: fast ? ["vp", "lint"] : ["vp", "lint", "--type-aware"],
      env: fast ? { PE_GATE_FAST: "1" } : undefined,
      cpus: 4,
    },
    {
      name: catalogStage,
      cwd: root,
      command: [process.execPath, "scripts/extract-api-index.ts"],
    },
    {
      name: "command table",
      cwd: root,
      command: [process.execPath, "scripts/refresh-command-table.ts", "--check"],
    },
    {
      name: "asks",
      cwd: resolve(root, "apps/host"),
      command: [process.execPath, "scripts/asks.ts", "--check"],
    },
    { name: "format", cwd: root, command: ["vp", "fmt", "--check"] },
    {
      name: "knip",
      cwd: root,
      command: ["vp", "exec", "knip", "--no-progress"],
      env: { PE_KNIP: "1" },
    },
  ];
  return (
    fast
      ? [...stages, ...typeCheckStages()]
      : [guards, ...stages, ...typeCheckStages(), ...fullChecks()]
  ).map((stage) => (stage.name === catalogStage ? stage : { ...stage, after: [catalogStage] }));
}

function typeCheckCommand(): Stage["command"] {
  const compiler = fileURLToPath(new URL(tsrs.bin.tsrs, import.meta.resolve("tsrs/package.json")));
  return [process.execPath, compiler, "--noEmit", "--singleThreaded"];
}

function typeCheckStages(): Stage[] {
  const typeCheck = typeCheckCommand();
  return ["apps", "packages", "products", "tests", "tools"].flatMap((folder) =>
    readdirSync(resolve(root, folder))
      .sort()
      .map((name) => ({ name: `types ${folder}/${name}`, cwd: resolve(root, folder, name) }))
      .filter(({ cwd }) => existsSync(resolve(cwd, "tsconfig.json")))
      .map((stage): Stage => ({ ...stage, command: [...typeCheck] })),
  );
}

function fullChecks(): Stage[] {
  const typeCheck = typeCheckCommand();
  return [
    {
      name: "neutral bundle",
      cwd: root,
      command: [process.execPath, "scripts/check-neutral-bundle.ts"],
    },
    {
      name: "do-sqlite compat",
      cwd: resolve(root, "packages/host-core"),
      command: [...typeCheck, "-p", "tsconfig.do-compat.json"],
    },
    {
      name: "Page projection",
      cwd: resolve(root, "apps/host"),
      command: [process.execPath, "scripts/snowdon-tour-page.mjs", "--check"],
    },
  ];
}

if (import.meta.main) {
  if (process.argv.includes("--help"))
    console.log(
      "gate.ts [--fast | --fmt]\n--fmt formats changed files. --fast skips the type-aware checks.",
    );
  else if (process.argv.includes("--fmt")) formatChanged();
  else {
    const delta = spawnSync("python", [".agents/skills/retro/scripts/pulse.py", "--worktree"], {
      cwd: resolve(root, ".."),
      stdio: "inherit",
    });
    if (delta.error) console.warn(delta.error.message);
    await takeLane("build");
    const results = await runStages("gate", gateStages(process.argv.includes("--fast")));
    const red = results.filter(({ green }) => !green).map(({ name }) => name);
    console.log(red.length ? `Gate RED: ${red.join(", ")}` : "Gate GREEN");
    process.exitCode = red.length ? 1 : 0;
  }
}
