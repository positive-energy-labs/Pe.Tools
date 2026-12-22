import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

export default function buildSpaceRunner() {
  execFileSync(
    "dotnet",
    [
      "build",
      "dotnet/Pe.Space.Runner/Pe.Space.Runner.csproj",
      "-c",
      "Release",
      "--no-restore",
      "-v:q",
      "-nologo",
    ],
    { cwd: resolve(import.meta.dirname, "../../../.."), stdio: "inherit" },
  );
}
