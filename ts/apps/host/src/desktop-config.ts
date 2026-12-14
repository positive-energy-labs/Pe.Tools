import { productInstallLayout } from "@pe/host-contracts/contracts";
import { toldHome } from "@pe/host-contracts/node/product-paths";
import { containsPath, stateTree } from "@pe/host-contracts/node/service-identity";
import type { HostLane, RuntimeOwner } from "@pe/host-contracts/runtime-owner";
import type { StateDirectory, StatePath, StateRoot } from "@pe/host-contracts/storage-types";
import type { HostConfig } from "@pe/host-core";
import type { PeaRuntimeCapabilities } from "@pe/runtime";
import { resolveRuntimeOwner } from "@pe/runtime/runtime-owner";
import { Context, Layer } from "effect";
import { join } from "node:path";

/** Bind a table row to its machine, retaining the machine root. */
export function stateScope(machine: StateRoot, path: StatePath): StateDirectory {
  if (!containsPath(machine.state, path))
    throw Error(`State scope belongs to another machine: ${path}`);
  return { path, machine };
}

/** The owner prefix every tray launch carries (`Pe.Host.Tray` Program.ParseOwner reads it); the tray never guesses. */
export function trayOwnerArguments(owner: RuntimeOwner): string[] {
  const root = owner.lane === "dev" ? owner.sourceRoot : owner.installedRoot;
  if (!root) throw Error(`A ${owner.lane} tray owner has no root.`);
  return ["--lane", owner.lane, "--root", root];
}

/**
 * The checkout's language roots, named once. C# mirror: `TsHostLauncher` (the one C# spelling of
 * the TS root). Everything else derives paths from a checkout root through these.
 */
export const checkoutLayout = { ts: "ts", dotnet: "dotnet" } as const;

/** Windows per-user local application data directory, when set in the process environment. */
export const osLocalAppDataRoot = (): string | null => process.env.LOCALAPPDATA?.trim() || null;

export type { HostLane } from "@pe/host-contracts/runtime-owner";

/** Machine state path table returned by `stateTree(rootPath)`. */
type DesktopStateTree = ReturnType<typeof stateTree>;

const NO_REVIT_ARGUMENT = "--no-revit";

/** Machine vs isolated-home SDK session/recents routing for the desktop Revit adapter. */
type DesktopRevitState =
  | { readonly kind: "machine" }
  | {
      readonly kind: "isolated";
      readonly recentsFile: string;
      readonly sessionFilesRoot: string;
      readonly sdkEnv: {
        readonly PE_SESSION_FILES_ROOT: string;
        readonly PE_SESSION_REGISTRY_ROOT: string;
      };
    };

/** Immutable desktop host configuration resolved explicitly at boot (zero import-time globals). */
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

/** Effect service tag carrying immutable desktop host configuration for `local/*` and shell consumers. */
export class DesktopHostConfig extends Context.Service<DesktopHostConfig, DesktopHostConfigValue>()(
  "pe/DesktopHostConfig",
) {
  static readonly layer = (config: DesktopHostConfigValue): Layer.Layer<DesktopHostConfig> =>
    Layer.succeed(DesktopHostConfig, config);
}

export interface ResolveDesktopHostConfigOptions {
  readonly buildStamp?: string | null;
}

/**
 * Explicit boot-time desktop config resolution.
 * Performs ZERO work at module import time and stores ZERO module-level state.
 */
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
  // The SDK splits PE_SESSION_FILES_ROOT on semicolons without an escaping rule.
  if (userHome?.found === "override" && owner.rootPath.includes(";")) {
    throw Error("The isolated home path cannot contain the SDK session-root separator (;).");
  }
  const isolatedSessionFilesRoot = join(owner.rootPath, "sdk", "files");
  const revitState: DesktopRevitState =
    userHome?.found === "override"
      ? Object.freeze({
          kind: "isolated" as const,
          recentsFile: join(userHome.path, "Revit", "recents.json"),
          sessionFilesRoot: isolatedSessionFilesRoot,
          sdkEnv: Object.freeze({
            PE_SESSION_FILES_ROOT: isolatedSessionFilesRoot,
            PE_SESSION_REGISTRY_ROOT: join(owner.rootPath, "sdk", "registry"),
          }),
        })
      : Object.freeze({ kind: "machine" as const });

  const rootPath = owner.rootPath;
  return Object.freeze({
    lane: owner.lane,
    serviceName: owner.serviceName,
    rootPath,
    // SDK service reuse compares the receipt to the manifest's launch entry. The PID
    // remains the serving Node process, whose lifetime is proven by the SDK owner lock.
    executablePath: owner.installedRoot
      ? join(owner.installedRoot, productInstallLayout["VersionedApp:host"])
      : process.execPath,
    processId: process.pid,
    sourceRoot: owner.sourceRoot,
    installedRoot: owner.installedRoot,
    buildStamp: options?.buildStamp ?? null,
    revit,
    revitState,
    stateTree: () => stateTree(rootPath),
  });
}

/** Project desktop host config into `@pe/host-core`'s portable `HostConfig` value (no OS paths/pids). */
export function toCoreHostConfig(cfg: DesktopHostConfigValue): HostConfig["Service"] {
  return Object.freeze({
    serviceName: cfg.serviceName,
    lane: cfg.lane,
    buildStamp: cfg.buildStamp,
    revit: cfg.revit,
  });
}

/** Project desktop host config into legacy runtime capability flags. */
export function toDesktopCapabilities(
  cfg: Pick<DesktopHostConfigValue, "revit">,
): PeaRuntimeCapabilities {
  return { revit: cfg.revit };
}

/** Canonical `pe.db` authority database path for a desktop host instance. */
export function desktopPeDbPath(
  cfg: Pick<DesktopHostConfigValue, "serviceName" | "stateTree">,
): string {
  return join(cfg.stateTree().directory("host", cfg.serviceName).path, "pe.db");
}

/** Canonical `cache.db` path for a desktop host instance. */
export function desktopCacheDbPath(
  cfg: Pick<DesktopHostConfigValue, "serviceName" | "stateTree">,
): string {
  return join(cfg.stateTree().directory("host", cfg.serviceName, "cache").path, "cache.db");
}

/** Canonical CAS root (`<root>/blobs/sha256/<aa>/<sha>`) for a desktop host instance. */
export function desktopBlobsRoot(
  cfg: Pick<DesktopHostConfigValue, "serviceName" | "stateTree">,
): string {
  return cfg.stateTree().directory("host", cfg.serviceName).path;
}
