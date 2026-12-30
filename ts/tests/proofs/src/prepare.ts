import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const checkout = resolve(import.meta.dirname, "../../../..");
const ts = join(checkout, "ts");
const proofs = join(ts, "tests", "proofs");
const receipt = join(checkout, ".artifacts", "proofs", "host-build.json");
const NOT_BUILT = [":!ts/tests", ":!ts/tools", ":!*.md"];
const BUILT = [
  "packages/ui/dist/pe-ui.css",
  "packages/ui/dist/pe-ui.js",
  "apps/host/dist/pe-plugin.mjs",
  "apps/web/dist/client/pe-web-build.json",
].map((path) => join(ts, path));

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

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: checkout, encoding: "utf8", maxBuffer: 1 << 28 });
const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

function hostState() {
  const scope = ["--", "ts", "dotnet", "product.payloads.json", ...NOT_BUILT];
  const added = git("ls-files", "-z", "--others", "--exclude-standard", ...scope);
  const files = added.split("\0").filter(Boolean);
  return JSON.stringify({
    source: sha(
      [
        git("ls-files", "-s", ...scope),
        git("diff", "HEAD", ...scope),
        ...files.map((file) => `${file} ${sha(readFileSync(join(checkout, file)))}`),
      ].join("\0"),
    ),
    built: BUILT.map((file) => (existsSync(file) ? sha(readFileSync(file)) : null)),
  });
}

function buildHost() {
  if (existsSync(receipt) && readFileSync(receipt, "utf8") === hostState())
    return console.log("Host and web are already built from this source.");
  run(join(ts, "packages/host-contracts"), ["node", "scripts/ops-catalog-hash.ts"]);
  run(ts, ["pnpm", "--filter", "@pe/ui", "build"]);
  if (process.platform === "win32" && !process.env.T3CODE_PE_DIR)
    run(join(ts, "apps/host"), ["node", "scripts/stage-t3-runtime.mjs", "--cache"]);
  run(ts, ["pnpm", "--filter", "@pe/host", "build:plugin"]);
  run(ts, ["pnpm", "--filter", "@pe/web", "build"], { PE_WEB_CHECKOUT_HOST: "1" });
  mkdirSync(dirname(receipt), { recursive: true });
  writeFileSync(receipt, hostState());
}

const withSdk = (...command: string[]) =>
  run(checkout, ["python", "tools/workstation.py", "with-sdk-source", "--", "dotnet", ...command]);
const buildProject = (project: string, configuration?: string) =>
  withSdk("build", project, ...(configuration ? ["-c", configuration] : []), "-v", "q");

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

export function prepareProofs(words: readonly string[]) {
  const files = proofFiles(words);
  run(proofs, ["pnpm", "exec", "vp", "test", "list", ...files]);
  buildHost();
  buildProject("dotnet/Pe.Rhvac.Tool/Pe.Rhvac.Tool.csproj", "Debug.R25");
  const text = files.map((file) => readFileSync(join(proofs, file), "utf8")).join("\n");
  for (const year of new Set([...text.matchAll(/\byear:\s*20(\d\d)\b/g)].map((found) => found[1])))
    buildProject("dotnet/Pe.App/Pe.App.csproj", `Debug.R${year}`);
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
  const revit = words.some((word) => /(^|\/)(pe-revit(\.exe)?|test-revit)$/.test(word));
  if (!project || !revit) return { kind: "nothing" };
  const year = after(words, "--year");
  const configuration = after(words, "--configuration") ?? (year && `Debug.R${year.slice(-2)}`);
  return { kind: "project", project, ...(configuration ? { configuration } : {}) };
}

if (import.meta.main) {
  const plan = planFor(process.argv.slice(2));
  try {
    if (plan.kind === "nothing") console.log("Nothing to prepare for this command.");
    if (plan.kind === "project") buildProject(plan.project, plan.configuration);
    if (plan.kind === "proofs") {
      run(checkout, ["python", "tools/workstation.py", "stage-npm-client"]);
      run(ts, ["pnpm", "install", "--frozen-lockfile", "--prefer-offline"]);
      withSdk("tool", "restore");
      prepareProofs(plan.words);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
