import { execFileSync, execSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { webClient, webRoot } from "../../../scripts/web-paths.ts";
import { spaceRunnerFramework } from "../src/local/space-runner-path.ts";

const hostDir = fileURLToPath(new URL("../", import.meta.url));
const tsRoot = resolve(hostDir, "../..");

function newestMtimeMs(dirs: readonly string[]): number {
  let newest = 0;
  const stack = [...dirs];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        const mtime = statSync(full).mtimeMs;
        if (mtime > newest) newest = mtime;
      }
    }
  }
  return newest;
}

function isStale(artifact: string, sourceDirs: readonly string[]): boolean {
  if (!existsSync(artifact)) return true;
  return statSync(artifact).mtimeMs < newestMtimeMs(sourceDirs);
}

function buildPluginIfStale() {
  const artifact = resolve(tsRoot, "apps/host/dist/pe-plugin.mjs");
  if (
    !isStale(artifact, [
      resolve(tsRoot, "apps/host/src"),
      resolve(tsRoot, "packages/host-core/src"),
      resolve(tsRoot, "packages/host-contracts/src"),
    ])
  )
    return;
  execSync("pnpm --filter @pe/host build:plugin", {
    cwd: tsRoot,
    stdio: ["ignore", "ignore", "inherit"],
  });
}

function buildWebIfStale() {
  const wantsBrowser = process.argv.some(
    (arg) => arg === "browser" || arg.includes(".browser.test."),
  );
  if (!wantsBrowser) return;
  const artifact = resolve(webClient, "pe-web-build.json");
  if (!isStale(artifact, [resolve(webRoot, "src"), resolve(tsRoot, "packages/ui/src")])) return;
  execSync("pnpm --filter @pe/web build", {
    cwd: tsRoot,
    env: { ...process.env, PE_WEB_CHECKOUT_HOST: "1" },
    stdio: ["ignore", "ignore", "inherit"],
  });
}

function buildUi() {
  execSync("pnpm --filter @pe/ui build", {
    cwd: hostDir,
    env: { ...process.env, NODE_ENV: "production" },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const bundle = new URL("../../../packages/ui/dist/pe-ui.js", import.meta.url);
  if (readFileSync(bundle, "utf8").includes("jsxDEV"))
    throw Error("@pe/ui built a development bundle (jsxDEV); host tests need the production one");
}

function buildSpaceRunner() {
  const repoRoot = resolve(import.meta.dirname, "../../../..");
  const assets = resolve(repoRoot, ".artifacts/obj/Pe.Space.Runner/Release/project.assets.json");
  const args = [
    "build",
    "dotnet/Pe.Space.Runner/Pe.Space.Runner.csproj",
    "-c",
    "Release",
    "-f",
    spaceRunnerFramework,
    ...(existsSync(assets) ? ["--no-restore"] : []),
    "-v:q",
    "-nologo",
  ];
  execFileSync("dotnet", args, { cwd: repoRoot, stdio: "inherit" });
}

export default function builds() {
  if (process.env.PE_HOST_BUILDS === "ready") return;
  buildPluginIfStale();
  buildUi();
  buildWebIfStale();
  buildSpaceRunner();
}

if (import.meta.main) builds();
