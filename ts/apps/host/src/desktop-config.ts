import { productInstallLayout } from "@pe/host-contracts/contracts";
import { toldHome } from "@pe/host-contracts/node/product-paths";
import { containsPath, stateTree } from "@pe/host-contracts/node/service-identity";
import type { HostLane, RuntimeOwner } from "@pe/host-contracts/runtime-owner";
import type { StateDirectory, StatePath, StateRoot } from "@pe/host-contracts/storage-types";
import type { HostConfig } from "@pe/host-core";
import { STATE_ROOT_ENV_VAR } from "@positive-energy/revit-client/session-discovery";
import type { PeaRuntimeCapabilities } from "@pe/runtime";
import { resolveRuntimeOwner } from "@pe/runtime/runtime-owner";
import { Context, Layer } from "effect";
import { join, resolve } from "node:path";

export function stateScope(machine: StateRoot, path: StatePath): StateDirectory {
  if (!containsPath(machine.state, path))
    throw Error(`State scope belongs to another machine: ${path}`);
  return { path, machine };
}

export function trayOwnerArguments(owner: RuntimeOwner): string[] {
  const root = owner.lane === "dev" ? owner.sourceRoot : owner.installedRoot;
  if (!root) throw Error(`A ${owner.lane} tray owner has no root.`);
  return ["--lane", owner.lane, "--root", root];
}

export const checkoutLayout = { ts: "ts", dotnet: "dotnet" } as const;

export const osLocalAppDataRoot = (): string | null => process.env.LOCALAPPDATA?.trim() || null;

export type { HostLane } from "@pe/host-contracts/runtime-owner";

type DesktopStateTree = ReturnType<typeof stateTree>;

const NO_REVIT_ARGUMENT = "--no-revit";
export const REVIT_LAUNCH_VARIABLE = "PE_TOOLS_REVIT_LAUNCH_ID";

type DesktopRevitState =
  | { readonly kind: "machine" }
  | {
      readonly kind: "isolated";
      readonly recentsFile: string;
      readonly launchId?: string;
      readonly stateRoot: string;
      readonly sessionFilesRoot: string;
      readonly sdkEnv: {
        readonly [STATE_ROOT_ENV_VAR]: string;
        readonly [key: string]: string | undefined;
      };
    };

export interface DesktopHostConfigValue {
  readonly lane: HostLane;
  readonly serviceName: string;
  readonly rootPath: string;
  readonly executablePath: string;
  readonly processId: number;
  readonly sourceRoot: string | null;
  readonly installedRoot: string | null;
  readonly buildStamp: string | null;
  readonly revit: boolean;
  readonly revitState: DesktopRevitState;
  readonly stateTree: () => DesktopStateTree;
}

export class DesktopHostConfig extends Context.Service<DesktopHostConfig, DesktopHostConfigValue>()(
  "pe/DesktopHostConfig",
) {
  static readonly layer = (config: DesktopHostConfigValue): Layer.Layer<DesktopHostConfig> =>
    Layer.succeed(DesktopHostConfig, config);
}

export interface ResolveDesktopHostConfigOptions {
  readonly buildStamp?: string | null;
}

export function resolveDesktopHostConfig(
  argv: readonly string[] = process.argv,
  options?: ResolveDesktopHostConfigOptions,
): DesktopHostConfigValue {
  const revit = !argv.includes(NO_REVIT_ARGUMENT) && process.env.PE_DEV_NO_REVIT !== "1";
  const owner = resolveRuntimeOwner({
    requireConfiguredLane: true,
    app: "host",
    noRevit: !revit,
  });

  const userHome = toldHome("user");
  const isolatedStateRoot = resolve(
    process.env[STATE_ROOT_ENV_VAR]?.trim() || join(owner.rootPath, "sdk", "state"),
  );
  if (userHome?.found === "override" && isolatedStateRoot.includes(";")) {
    throw Error("The isolated SDK state root cannot contain the session-root separator (;).");
  }
  const revitState: DesktopRevitState =
    userHome?.found === "override"
      ? Object.freeze({
          kind: "isolated" as const,
          recentsFile: join(userHome.path, "Revit", "recents.json"),
          launchId: process.env[REVIT_LAUNCH_VARIABLE]?.trim() || undefined,
          stateRoot: isolatedStateRoot,
          sessionFilesRoot: isolatedStateRoot,
          sdkEnv: Object.freeze({
            [STATE_ROOT_ENV_VAR]: isolatedStateRoot,
          }),
        })
      : Object.freeze({ kind: "machine" as const });

  const rootPath = owner.rootPath;
  return Object.freeze({
    lane: owner.lane,
    serviceName: owner.serviceName,
    rootPath,
    executablePath: owner.installedRoot
      ? join(owner.installedRoot, productInstallLayout["VersionedApp:host"])
      : process.execPath,
    processId: owner.lane === "installed" ? process.ppid : process.pid,
    sourceRoot: owner.sourceRoot,
    installedRoot: owner.installedRoot,
    buildStamp: options?.buildStamp ?? null,
    revit,
    revitState,
    stateTree: () => stateTree(rootPath),
  });
}

export function toCoreHostConfig(cfg: DesktopHostConfigValue): HostConfig["Service"] {
  return Object.freeze({
    serviceName: cfg.serviceName,
    lane: cfg.lane,
    buildStamp: cfg.buildStamp,
    revit: cfg.revit,
  });
}

export function toDesktopCapabilities(
  cfg: Pick<DesktopHostConfigValue, "revit">,
): PeaRuntimeCapabilities {
  return { revit: cfg.revit };
}

export function desktopPeDbPath(
  cfg: Pick<DesktopHostConfigValue, "serviceName" | "stateTree">,
): string {
  return join(cfg.stateTree().directory("host", cfg.serviceName).path, "pe.db");
}

export function desktopCacheDbPath(
  cfg: Pick<DesktopHostConfigValue, "serviceName" | "stateTree">,
): string {
  return join(cfg.stateTree().directory("host", cfg.serviceName, "cache").path, "cache.db");
}

export function desktopBlobsRoot(
  cfg: Pick<DesktopHostConfigValue, "serviceName" | "stateTree">,
): string {
  return cfg.stateTree().directory("host", cfg.serviceName).path;
}
