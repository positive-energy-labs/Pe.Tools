import { isSea } from "node:sea";
import {
  HOST_CONTEXT_VARIABLE,
  hostProcessIdentity,
  productInstallLayout,
} from "@pe/host-contracts/contracts";
import { normalizeSourceRoot } from "@pe/host-contracts/pe-service";
import {
  checkoutRootFrom,
  hostServiceName,
  productRoot,
  sourceRootVariable,
  runtimeOwnerRejection,
  installedRuntimeRoot,
  type HostLane,
} from "@pe/host-contracts/service-identity";

export type ResolveRuntimeOwnerOptions = {
  /** Require PE_LANE to be explicitly configured ('dev' or 'installed') rather than defaulting. */
  readonly requireConfiguredLane?: boolean;
  /** Override the installed app role (otherwise inferred from process.execPath). */
  readonly app?: "host" | "pea";
  /** Whether the runtime explicitly runs without Revit (--no-revit, dev lane only). */
  readonly noRevit?: boolean;
};

export type ResolvedLaneAndRoot = {
  readonly lane: HostLane;
  readonly sourceRoot: string | null;
  readonly serviceName: string;
  readonly installedRoot: string | null;
};

export type ResolvedRuntimeOwner = ResolvedLaneAndRoot & {
  /** The one verified state root for this runtime, computed from the resolved lane and root. */
  readonly rootPath: string;
};

/**
 * Single canonical lane-and-root resolver for source dev, packaged dev SEA, and installed SEA
 * runtimes. Source modules execute only on the dev lane for their actual checkout; packaged SEA
 * executables honor explicit PE_LANE ('dev' requires executing from a Pe.Tools checkout, while
 * 'installed' or default requires their canonical SDK manifest location).
 */
export function resolveLaneAndRoot(options: ResolveRuntimeOwnerOptions = {}): ResolvedLaneAndRoot {
  const configured = process.env.PE_LANE?.trim().toLowerCase();
  if (configured && configured !== "dev" && configured !== "installed") {
    throw Error(
      options.requireConfiguredLane
        ? `PE_LANE must be 'dev' or 'installed' to resolve host ownership (got ${JSON.stringify(process.env.PE_LANE)}); ` +
            "the host lane is the SDK-owned PE_LANE signal and this host refuses to guess it."
        : `Unknown runtime lane '${configured}'.`,
    );
  }
  if (options.requireConfiguredLane && !configured) {
    throw Error(
      `PE_LANE must be 'dev' or 'installed' to resolve host ownership (got ${JSON.stringify(process.env.PE_LANE)}); ` +
        "the host lane is the SDK-owned PE_LANE signal and this host refuses to guess it.",
    );
  }
  const bundled = isSea();
  const lane: HostLane =
    configured === "dev" || configured === "installed" ? configured : bundled ? "installed" : "dev";
  if (lane === "installed" && !bundled) {
    throw Error(
      options.app === "host"
        ? "Installed host cannot execute from source code."
        : "Source CLI code cannot claim the installed runtime lane.",
    );
  }
  if (options.noRevit && lane !== "dev")
    throw Error("--no-revit is available only for the dev host.");

  const checkoutRoot = bundled
    ? checkoutRootFrom(process.execPath)
    : checkoutRootFrom(import.meta.dirname);
  if (lane === "dev" && !checkoutRoot) {
    throw Error(
      bundled
        ? "A packaged dev runtime must execute from a Pe.Tools checkout."
        : "Source CLI code requires its actual Pe.Tools checkout.",
    );
  }
  const sourceRoot = lane === "dev" ? checkoutRoot : null;
  if (lane === "installed" && process.env[sourceRootVariable]?.trim())
    throw Error("An installed runtime cannot claim a checkout source root.");

  // This shared context runs in both packaged Host and Pea: the executable's own manifest entry says
  // which, and installedRuntimeRoot then requires the SDK manifest at that install (copies refuse).
  const installedApp =
    options.app ??
    (normalizeSourceRoot(process.execPath).endsWith(
      `/${productInstallLayout["VersionedApp:host"].toLowerCase()}`,
    )
      ? "host"
      : "pea");
  const installedRoot = lane === "installed" ? installedRuntimeRoot(installedApp) : null;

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
  // Departs from "operator cwd picks the checkout": a host-spawned child (the Pea MCP server) carries
  // the host's URL and context, so the host already named the runtime, and the harness's cwd (its
  // world root) may sit in any checkout. The source-root variable and checkout location still hold.
  const hostSpawned =
    /^https?:\/\//i.test(process.env[hostProcessIdentity.hostBaseUrlVariable]?.trim() ?? "") &&
    Boolean(process.env[HOST_CONTEXT_VARIABLE]?.trim());
  if (lane === "dev") {
    const cwdRoot = checkoutRootFrom(process.cwd());
    for (const candidate of [
      process.env[sourceRootVariable]?.trim(),
      hostSpawned ? null : cwdRoot,
    ]) {
      if (!candidate) continue;
      const rejection = runtimeOwnerRejection(owner, { ...owner, sourceRoot: candidate });
      if (rejection) throw Error(rejection);
    }
  }
  return owner;
}

/** Resolve the runtime's canonical owner and verified state root in one pass. */
export function resolveRuntimeOwner(
  options: ResolveRuntimeOwnerOptions = {},
): ResolvedRuntimeOwner {
  const owner = resolveLaneAndRoot(options);
  return { ...owner, rootPath: productRoot(owner) };
}

/** This runtime's state root, from the owner it resolved (never a default). */
export const runtimeRoot = (): string => resolveRuntimeOwner().rootPath;
