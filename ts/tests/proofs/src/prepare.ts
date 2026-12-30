import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

export const checkout = resolve(import.meta.dirname, "../../../..");
const ts = join(checkout, "ts");
const proofs = join(ts, "tests", "proofs");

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
  run(join(ts, "packages/host-contracts"), ["node", "scripts/ops-catalog-hash.ts"]);
  if (process.platform === "win32" && !process.env.T3CODE_PE_DIR)
    run(join(ts, "apps/host"), ["node", "scripts/stage-t3-runtime.mjs", "--cache"]);
  run(proofs, ["pnpm", "exec", "vp", "run", "host"], {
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

function proofFiles(words: readonly string[]) {
  const names = words.filter(
    (word, at) => !/^-/.test(word) && !/^(-t|--.*)$/.test(words[at - 1] ?? ""),
  );
  const files = readdirSync(proofs).filter(
    (file) =>
      file.endsWith(".proof.ts") && (!names.length || names.some((name) => file.includes(name))),
  );
  if (!files.length) throw Error(`No proof in ts/tests/proofs matches: ${names.join(" ")}`);
  return files;
}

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

export function prepareProofs(words: readonly string[]) {
  checkClient();
  const files = proofFiles(words);
  run(proofs, ["pnpm", "exec", "vp", "test", "list", ...files]);
  buildHost();
  buildProject("dotnet/Pe.Rhvac.Tool/Pe.Rhvac.Tool.csproj", "Debug.R25");
  buildProject("dotnet/Pe.Space.Runner/Pe.Space.Runner.csproj", "Release");
  const text = files.map((file) => readFileSync(join(proofs, file), "utf8")).join("\n");
  for (const year of new Set([...text.matchAll(/\byear:\s*(20\d\d)\b/g)].map((found) => found[1]!)))
    run(checkout, [
      ...["dotnet", "tool", "run", "pe-sdk", "--", "session", "match", "--build-only"],
      ...["--project", ADDIN, "--year", year, "--configuration", configurationFor(year)],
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
  const start = words.findIndex((word, at) => word === "test" && words[at + 1] === "run");
  if (words.some((word) => /(^|\/)ts\/tests\/proofs\/?$/.test(word)) && start >= 0)
    return { kind: "proofs", words: words.slice(start + 2) };
  const project = after(words, "--project");
  const revit = words.some((word) => /(^|\/)(pe-sdk(\.exe)?|test-revit)$/.test(word));
  if (!project || !revit) return { kind: "nothing" };
  const year = after(words, "--year");
  const configuration = after(words, "--configuration") ?? (year && configurationFor(year));
  return { kind: "project", project, ...(configuration ? { configuration } : {}) };
}

if (import.meta.main) {
  const plan = planFor(process.argv.slice(2));
  try {
    if (plan.kind === "nothing") console.log("Nothing to prepare for this command.");
    if (plan.kind === "project") buildProject(plan.project, plan.configuration);
    if (plan.kind === "proofs") {
      run(ts, ["pnpm", "install", "--frozen-lockfile", "--prefer-offline"]);
      run(checkout, ["dotnet", "tool", "restore"]);
      prepareProofs(plan.words);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
