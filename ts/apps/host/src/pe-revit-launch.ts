// Product adapter over the SDK-owned pe-revit-cli.ts (vendored verbatim — do not fork it again).
// Delegates directly to `local/sdk-cli-step.ts` with explicit `DesktopHostConfigValue` (zero globals).

import type { PeRevitLaunch } from "@pe/host-contracts/node/pe-revit-cli";
import { resolveDesktopHostConfig, type DesktopHostConfigValue } from "./desktop-config.ts";
import { peRevitLaunchForConfig } from "./local/sdk-cli-step.ts";

export {
  validatePeRevitEnvelope,
  parsePeRevitEnvelope,
} from "@pe/host-contracts/node/pe-revit-cli";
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

/** An apphost that cannot start (no .NET runtime) explains itself on stderr only; keep the tail with the error. */
export function withStderr(error: unknown, stderr: string): Error {
  const failure = error instanceof Error ? error : new Error(String(error));
  const tail = stderr.trim();
  return tail ? new Error(`${failure.message}; stderr: ${tail}`) : failure;
}
