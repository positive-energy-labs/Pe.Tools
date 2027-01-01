import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { gitTreeKey, listFiles, runWithTreeCache } from "./prepare-cache.ts";

export const checkout = resolve(import.meta.dirname, "../../../..");
const ts = join(checkout, "ts");
const proofs = join(ts, "tests", "proofs");
const vpBin = () => join(proofs, "node_modules/vite-plus/bin/vp");
const roundSeconds = (ms: number) => Math.round(ms / 10) / 100;
const prepareTimingFile = (root: string) => join(root, ".artifacts", "proofs", "last-prepare.json");
const headCommit = (root: string) => {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
};

export function recordPrepareTiming(words: readonly string[], seconds: number, root = checkout) {
  const file = prepareTimingFile(root);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ words: [...words], commit: headCommit(root), seconds }));
}

export function readPrepareTiming(words: readonly string[], root = checkout): number | undefined {
  const file = prepareTimingFile(root);
  if (!statSync(file, { throwIfNoEntry: false })) return undefined;
  try {
    const saved = readJson(file) as {
      words?: unknown;
      commit?: string | null;
      seconds?: unknown;
    };
    if (
      JSON.stringify(saved.words) === JSON.stringify(words) &&
      saved.commit === headCommit(root) &&
      typeof saved.seconds === "number" &&
      Number.isFinite(saved.seconds)
    )
      return saved.seconds;
  } catch {}
  return undefined;
}

function run(cwd: string, command: readonly string[], env: NodeJS.ProcessEnv = {}) {
  const started = Date.now();
  const [program, ...args] = command as [string, ...string[]];
  const { status, error } = spawnSync(program, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: "inherit",
    shell: process.platform === "win32" && program === "pnpm",
  });
  if (error || status !== 0)
    throw Error(`${command.join(" ")} failed (${error?.message ?? `exit ${status}`}).`);
  console.log(`Built in ${Math.round((Date.now() - started) / 1000)} s: ${command.join(" ")}`);
}

function buildHost() {
  if (process.platform === "win32" && !process.env.T3CODE_PE_DIR)
    run(join(ts, "apps/host"), ["node", "scripts/stage-t3-runtime.mjs", "--cache"]);
  run(proofs, [process.execPath, vpBin(), "run", "host"], {
    NODE_ENV: "production",
    PE_WEB_CHECKOUT_HOST: "1",
    PE_PAYLOADS: readFileSync(join(checkout, "product.payloads.json"), "utf8"),
  });
}

export const ADDIN = join(checkout, "dotnet", "Pe.App", "Pe.App.csproj");
export const configurationFor = (year: number | string) => `Debug.R${String(year).slice(-2)}`;

const buildProject = (project: string, configuration?: string) =>
  run(checkout, [
    "python",
    "tools/workstation.py",
    "build-lane",
    "--",
    "dotnet",
    "build",
    project,
    ...(configuration ? ["-c", configuration] : []),
    "-v",
    "q",
  ]);

const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8"));

export function checkClient(root = checkout) {
  const pinned = readJson(join(root, "global.json"))["msbuild-sdks"]["PeSdk"];
  const client = join(
    root,
    "ts/tests/proofs/node_modules/@positive-energy/sdk-client/package.json",
  );
  if (!statSync(client, { throwIfNoEntry: false }))
    throw Error("The SDK client @positive-energy/sdk-client is missing. Run `mise run setup`.");
  const { version } = readJson(client);
  if (version !== pinned)
    throw Error(
      `The installed SDK client is ${version}, but this repo pins ${pinned}. Run \`mise run setup\`.`,
    );
}

export function selectProofs(words: readonly string[]): { years: number[]; screen: boolean } {
  using dir = mkdtempDisposableSync(join(tmpdir(), "pe-proof-"));
  const file = join(dir.path, "selection.json");
  run(proofs, [process.execPath, vpBin(), "test", "run", ...words], {
    PE_PROOF_SELECTION: file,
    JOB_REVIT_SEAT: "none",
    JOB_RESULT_FILE: undefined,
  });
  return readJson(file);
}

const projectOutputs = (project: string, configuration: string) => () => {
  const dir = dirname(join(checkout, project));
  const name = basename(project, ".csproj");
  const assets = join(checkout, ".artifacts", "obj", name, configuration, "project.assets.json");
  if (!statSync(assets, { throwIfNoEntry: false })?.isFile()) return [];
  const bins = listFiles(join(dir, "bin", configuration));
  return bins.length ? [...bins, assets] : [];
};

const apiIndexOutputs = () => {
  const api = listFiles(join(ts, ".generated", "api-index"));
  const contracts = listFiles(join(ts, "packages/host-contracts/generated"), (n) =>
    n.endsWith(".generated.ts"),
  );
  return api.length && contracts.length ? [...api, ...contracts] : [];
};

export function prepareProofs(words?: readonly string[]) {
  const treeKey = gitTreeKey(checkout);
  const apiState = runWithTreeCache(checkout, "api-index", treeKey, apiIndexOutputs, () =>
    run(ts, ["node", "scripts/extract-api-index.ts"]),
  );
  if (apiState === "skipped") console.log("Skipped unchanged: node scripts/extract-api-index.ts");
  const years = words ? selectProofs(words).years : [];
  buildHost();
  for (const [project, configuration] of [
    ["dotnet/Pe.Rhvac.Tool/Pe.Rhvac.Tool.csproj", "Debug.R25"],
    ["dotnet/Pe.Space.Runner/Pe.Space.Runner.csproj", "Release"],
  ] as const) {
    const key = `${basename(project, ".csproj")}-${configuration}`.toLowerCase();
    const state = runWithTreeCache(
      checkout,
      key,
      treeKey,
      projectOutputs(project, configuration),
      () => buildProject(project, configuration),
    );
    if (state === "skipped")
      console.log(`Skipped unchanged: dotnet build ${project} -c ${configuration}`);
  }
  for (const year of years)
    run(checkout, [
      "dotnet",
      "tool",
      "run",
      "pe-sdk",
      "--",
      "session",
      "match",
      "--build-only",
      "--project",
      ADDIN,
      "--year",
      String(year),
      "--configuration",
      configurationFor(year),
    ]);
}

const after = (words: readonly string[], name: string) => {
  const inline = words.find((word) => word.startsWith(`${name}=`));
  return (
    inline?.slice(name.length + 1) ??
    (words.includes(name) ? words[words.indexOf(name) + 1] : undefined)
  );
};

export type Plan =
  | { kind: "proofs"; words: readonly string[] }
  | { kind: "project"; project: string; configuration?: string }
  | { kind: "nothing" };

export function planFor(command: readonly string[]): Plan {
  const words = command.map((word) => word.replaceAll("\\", "/"));
  const proof = ["pnpm", "--dir", "ts/tests/proofs", "exec", "vp", "test", "run"];
  if (proof.every((word, at) => words[at] === word)) {
    const args = command.slice(proof.length);
    if (args.some((arg) => /^(-[cmr]|--(config|mode|root|project|workspace))(=|$)/.test(arg)))
      return { kind: "nothing" };
    return { kind: "proofs", words: args };
  }
  const project = after(words, "--project");
  const revit = words.some((word) => /(^|\/)(pe-sdk(\.exe)?|test-revit)$/.test(word));
  if (!project || !revit) return { kind: "nothing" };
  const year = after(words, "--year");
  const configuration = after(words, "--configuration") ?? (year && configurationFor(year));
  return { kind: "project", project, ...(configuration ? { configuration } : {}) };
}

export function preparedFor(words: readonly string[], prepared?: string) {
  if (!prepared) return false;
  try {
    const plan = planFor(JSON.parse(prepared));
    return plan.kind === "proofs" && JSON.stringify(plan.words) === JSON.stringify(words);
  } catch {
    return false;
  }
}

if (import.meta.main) {
  const plan = planFor(process.argv.slice(2));
  try {
    if (plan.kind === "nothing") console.log("Nothing to prepare for this command.");
    if (plan.kind === "project") buildProject(plan.project, plan.configuration);
    if (plan.kind === "proofs") {
      const started = performance.now();
      run(ts, ["pnpm", "install", "--frozen-lockfile", "--prefer-offline"]);
      run(checkout, ["dotnet", "tool", "restore"]);
      checkClient();
      prepareProofs(plan.words);
      recordPrepareTiming(plan.words, roundSeconds(performance.now() - started));
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
