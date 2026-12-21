import { join } from "node:path";

// Exercise the shipped .NET Framework target on Windows and the portable target elsewhere.
export const spaceRunnerFramework = process.platform === "win32" ? "net48" : "net8.0";

export function checkoutSpaceRunner(root: string, configuration: "Release" | "Debug") {
  const entry = spaceRunnerFramework === "net48" ? "Pe.Space.Runner.exe" : "Pe.Space.Runner";
  return join(root, "dotnet", "Pe.Space.Runner", "bin", configuration, spaceRunnerFramework, entry);
}
