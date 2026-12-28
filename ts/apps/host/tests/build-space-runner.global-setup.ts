import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { spaceRunnerFramework } from "../src/local/space-runner-path.ts";

export default function buildSpaceRunner() {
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
