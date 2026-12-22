import type { PeRevitLaunch } from "@pe/host-contracts/node/pe-revit-cli";
import { resolveDesktopHostConfig, type DesktopHostConfigValue } from "./desktop-config.ts";
import { peRevitLaunchForConfig } from "./local/sdk-cli-step.ts";

export { parsePeRevitEnvelope } from "@pe/host-contracts/node/pe-revit-cli";
export type { PeRevitLaunch } from "@pe/host-contracts/node/pe-revit-cli";

export function peRevitLauncher(
  config: Pick<DesktopHostConfigValue, "lane" | "sourceRoot"> & {
    readonly revitState?: DesktopHostConfigValue["revitState"];
  } = resolveDesktopHostConfig(),
): PeRevitLaunch & { env?: NodeJS.ProcessEnv } {
  return peRevitLaunchForConfig({
    lane: config.lane,
    sourceRoot: config.sourceRoot,
    revitState: config.revitState ?? { kind: "machine" },
  });
}

export function withStderr(error: unknown, stderr: string): Error {
  const failure = error instanceof Error ? error : new Error(String(error));
  const tail = stderr.trim();
  return tail ? new Error(`${failure.message}; stderr: ${tail}`) : failure;
}
