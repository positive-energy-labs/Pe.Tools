import { execFileSync, execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spaceRunnerFramework } from "../src/local/space-runner-path.ts";

function buildUi() {
  execSync("pnpm --filter @pe/ui build", {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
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
  buildUi();
  buildSpaceRunner();
}

if (import.meta.main) builds();
