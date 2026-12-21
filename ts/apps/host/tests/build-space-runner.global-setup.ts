import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { spaceRunnerFramework } from "../src/local/space-runner-path.ts";

// Host integration tests launch the checkout's Release executable. Setup restores this configuration.
export default function buildSpaceRunner() {
  execFileSync(
    "dotnet",
    [
      "build",
      "dotnet/Pe.Space.Runner/Pe.Space.Runner.csproj",
      "-c",
      "Release",
      "-f",
      spaceRunnerFramework,
      "--no-restore",
      "-v:q",
      "-nologo",
    ],
    { cwd: resolve(import.meta.dirname, "../../../.."), stdio: "inherit" },
  );
}
