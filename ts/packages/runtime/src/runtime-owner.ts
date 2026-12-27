import { HOST_CONTEXT_VARIABLE, hostProcessIdentity } from "@pe/host-contracts/contracts";
import { homesConfigKind, useHomesConfig } from "@pe/host-contracts/node/product-paths";
import {
  checkoutRootFrom,
  installedNodeApp,
  productRoot,
  runtimeOwnerRejection,
  sourceServiceName,
  stateTree,
} from "@pe/host-contracts/node/service-identity";
import { isAbsolute, resolve } from "node:path";

import type { HostLane } from "@pe/host-contracts/runtime-owner";

const sourceRootVariable = "PE_TOOLS_SOURCE_ROOT";

export type ResolveRuntimeOwnerOptions = {
  readonly requireConfiguredLane?: boolean;
  readonly app?: "host" | "pea";
  readonly noRevit?: boolean;
};

export type ResolvedLaneAndRoot = {
  readonly lane: HostLane;
  readonly sourceRoot: string | null;
  readonly serviceName: string;
  readonly installedRoot: string | null;
};

export type ResolvedRuntimeOwner = ResolvedLaneAndRoot & {
  readonly rootPath: string;
};

export function hostServiceName(lane: HostLane, sourceRoot: string | null): string {
  if (lane === "installed") return hostProcessIdentity.serviceName;
  if (!sourceRoot) throw new Error("A dev host requires a source root for service identity.");
  return sourceServiceName(hostProcessIdentity.serviceName, sourceRoot);
}

export function resolveLaneAndRoot(options: ResolveRuntimeOwnerOptions = {}): ResolvedLaneAndRoot {
  const rawLane = (process.env.PE_HOST_LANE || process.env.PE_LANE)?.trim().toLowerCase();
  const override = process.env.PE_HOST_RUNTIME_ROOT?.trim();
  const plugin = process.env.T3CODE_PLUGIN_ENTRY?.trim();
  const installed = installedNodeApp();
  const installedRoot = installed?.root ?? null;

  if (rawLane && rawLane !== "dev" && rawLane !== "installed")
    throw Error(`PE_LANE must be 'dev' or 'installed' (got ${JSON.stringify(rawLane)}).`);
  if (override && !isAbsolute(override))
    throw Error("PE_HOST_RUNTIME_ROOT must be an absolute path.");
  if (installedRoot) {
    if (rawLane === "dev" || override || process.env[sourceRootVariable]?.trim())
      throw Error("An installed runtime cannot claim a checkout or state override.");
    if (options.app && options.app !== installed?.app)
      throw Error(`Installed ${options.app} must execute its own app.`);
    if (options.noRevit) throw Error("--no-revit is available only for the dev host.");
  } else if (rawLane === "installed") {
    throw Error("An installed runtime requires the shared Node from its SDK install.");
  } else if (!rawLane && !plugin && options.requireConfiguredLane) {
    throw Error("PE_LANE must be 'dev' or 'installed' to resolve host ownership.");
  }

  const lane: HostLane = installedRoot ? "installed" : "dev";
  const sourceRoot =
    lane === "installed"
      ? null
      : ((plugin ? checkoutRootFrom(plugin) : null) ??
        checkoutRootFrom(import.meta.dirname) ??
        override ??
        null);
  if (lane === "dev" && !sourceRoot)
    throw Error("Source CLI code requires its actual Pe.Tools checkout.");

  const baseServiceName = hostServiceName(lane, sourceRoot);
  const configuredServiceName = process.env[hostProcessIdentity.serviceNameVariable]?.trim();
  let serviceName: string;
  if (options.noRevit !== undefined) {
    const expectedServiceName = options.noRevit ? `${baseServiceName}-no-revit` : baseServiceName;
    if (configuredServiceName && configuredServiceName !== expectedServiceName) {
      throw Error(
        `${hostProcessIdentity.serviceNameVariable}=${JSON.stringify(configuredServiceName)} does not match ` +
          `${lane} runtime identity ${JSON.stringify(expectedServiceName)}.`,
      );
    }
    serviceName = expectedServiceName;
  } else {
    serviceName = configuredServiceName || baseServiceName;
    if (
      serviceName !== baseServiceName &&
      !(lane === "dev" && serviceName === `${baseServiceName}-no-revit`)
    ) {
      throw Error(`Configured host service '${serviceName}' does not belong to this runtime.`);
    }
  }

  const owner: ResolvedLaneAndRoot = { lane, sourceRoot, installedRoot, serviceName };
  const hostSpawned =
    /^https?:\/\//i.test(process.env[hostProcessIdentity.hostBaseUrlVariable]?.trim() ?? "") &&
    Boolean(process.env[HOST_CONTEXT_VARIABLE]?.trim());
  if (lane === "dev" && !override) {
    const cwdRoot = checkoutRootFrom(process.cwd());
    for (const candidate of [
      process.env[sourceRootVariable]?.trim(),
      hostSpawned || plugin ? null : cwdRoot,
    ]) {
      if (!candidate) continue;
      const rejection = runtimeOwnerRejection(owner, { ...owner, sourceRoot: candidate });
      if (rejection) throw Error(rejection);
    }
  }
  return owner;
}

export function resolveRuntimeOwner(
  options: ResolveRuntimeOwnerOptions = {},
): ResolvedRuntimeOwner {
  const owner = resolveLaneAndRoot(options);
  const explicitRuntimeRoot = process.env.PE_HOST_RUNTIME_ROOT?.trim();
  if (explicitRuntimeRoot) {
    const rootPath = resolve(explicitRuntimeRoot);
    useHomesConfig(homesConfigKind.in(stateTree(rootPath)));
    return { ...owner, rootPath };
  }
  return { ...owner, rootPath: productRoot(owner) };
}

export const runtimeRoot = (): string => resolveRuntimeOwner().rootPath;
