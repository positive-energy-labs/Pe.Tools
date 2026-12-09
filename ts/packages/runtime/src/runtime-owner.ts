import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isSea } from "node:sea";
import {
  HOST_CONTEXT_VARIABLE,
  hostProcessIdentity,
  productIdentity,
  productInstallLayout,
} from "@pe/host-contracts/contracts";
import { normalizeSourceRoot } from "@pe/host-contracts/pe-service";
import { homesConfigKind, useHomesConfig } from "@pe/host-contracts/product-paths";
import {
  checkoutRootFrom,
  hostServiceName,
  productRoot,
  sourceRootVariable,
  stateTree,
  runtimeOwnerRejection,
  installedRuntimeRoot,
  type HostLane,
} from "@pe/host-contracts/service-identity";

export type ResolveRuntimeOwnerOptions = {
  /** Require PE_LANE (or PE_HOST_LANE) to be explicitly configured ('dev' or 'installed') rather than defaulting. */
  readonly requireConfiguredLane?: boolean;
  /** Override the installed app role (otherwise inferred from process.execPath / plugin host). */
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

function isPeToolsInstallRoot(candidate: string): boolean {
  const manifest = join(candidate, "product.payloads.json");
  if (!existsSync(manifest)) return false;
  try {
    const decoded: unknown = JSON.parse(readFileSync(manifest, "utf8"));
    return (
      typeof decoded === "object" &&
      decoded !== null &&
      "product" in decoded &&
      decoded.product === productIdentity.productName &&
      "vendor" in decoded &&
      decoded.vendor === productIdentity.vendorName
    );
  } catch {
    return false;
  }
}

function findInstallRootFrom(start: string): string | null {
  let dir = resolve(start);
  for (;;) {
    if (isPeToolsInstallRoot(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Single canonical lane-and-root resolver for source dev, packaged dev SEA, installed SEA, and
 * T3 single-server plugin (`pe-plugin.mjs`) runtimes. Source modules execute only on the dev lane
 * for their actual checkout; packaged SEA executables and T3 plugin hosts honor explicit
 * `PE_HOST_LANE` / `PE_LANE` and `PE_HOST_RUNTIME_ROOT` overrides while safely distinguishing
 * `Pe.Host.exe` from dev `node`.
 */
export function resolveLaneAndRoot(options: ResolveRuntimeOwnerOptions = {}): ResolvedLaneAndRoot {
  const hostLaneEnv = process.env.PE_HOST_LANE?.trim().toLowerCase();
  const rawLaneEnv = hostLaneEnv || process.env.PE_LANE?.trim().toLowerCase();
  const explicitRuntimeRoot = process.env.PE_HOST_RUNTIME_ROOT?.trim() || "";
  const pluginEntry = process.env.T3CODE_PLUGIN_ENTRY?.trim() || "";
  const isPluginHost = Boolean(pluginEntry);
  const pluginHosted = isPluginHost || Boolean(explicitRuntimeRoot) || Boolean(hostLaneEnv);

  const normalizedExec = normalizeSourceRoot(process.execPath);
  const hostInstallEntry = productInstallLayout["VersionedApp:host"].toLowerCase();
  const isHostExecutable = normalizedExec.endsWith(`/${hostInstallEntry}`);

  if (rawLaneEnv && rawLaneEnv !== "dev" && rawLaneEnv !== "installed") {
    throw Error(
      options.requireConfiguredLane
        ? `PE_LANE must be 'dev' or 'installed' to resolve host ownership (got ${JSON.stringify(process.env.PE_HOST_LANE ?? process.env.PE_LANE)}); ` +
            "the host lane is the SDK-owned PE_LANE signal and this host refuses to guess it."
        : `Unknown runtime lane '${rawLaneEnv}'.`,
    );
  }

  const bundled = isSea();
  const inferredPluginCheckout = pluginHosted
    ? ((pluginEntry ? checkoutRootFrom(pluginEntry) : null) ??
      (explicitRuntimeRoot ? checkoutRootFrom(explicitRuntimeRoot) : null) ??
      (isHostExecutable
        ? checkoutRootFrom(process.execPath)
        : checkoutRootFrom(import.meta.dirname)))
    : null;
  const inferredPluginInstallRoot = pluginHosted
    ? ((isHostExecutable && !checkoutRootFrom(process.execPath)
        ? findInstallRootFrom(dirname(process.execPath))
        : null) ??
      (explicitRuntimeRoot && isPeToolsInstallRoot(resolve(explicitRuntimeRoot))
        ? resolve(explicitRuntimeRoot)
        : null) ??
      (pluginEntry ? findInstallRootFrom(dirname(resolve(pluginEntry))) : null))
    : null;

  let lane: HostLane;
  if (rawLaneEnv === "dev" || rawLaneEnv === "installed") {
    lane = rawLaneEnv;
  } else if (options.requireConfiguredLane) {
    if (pluginHosted) {
      if (
        inferredPluginInstallRoot &&
        (!inferredPluginCheckout || (isHostExecutable && !checkoutRootFrom(process.execPath)))
      ) {
        lane = "installed";
      } else if (inferredPluginCheckout || explicitRuntimeRoot) {
        lane = "dev";
      } else {
        throw Error(
          `PE_LANE must be 'dev' or 'installed' to resolve host ownership (got ${JSON.stringify(process.env.PE_LANE)}); ` +
            "the host lane is the SDK-owned PE_LANE signal and this host refuses to guess it.",
        );
      }
    } else {
      throw Error(
        `PE_LANE must be 'dev' or 'installed' to resolve host ownership (got ${JSON.stringify(process.env.PE_LANE)}); ` +
          "the host lane is the SDK-owned PE_LANE signal and this host refuses to guess it.",
      );
    }
  } else {
    lane =
      bundled ||
      (pluginHosted &&
        Boolean(inferredPluginInstallRoot) &&
        (!inferredPluginCheckout || (isHostExecutable && !checkoutRootFrom(process.execPath))))
        ? "installed"
        : "dev";
  }

  if (lane === "installed" && !bundled && !pluginHosted) {
    throw Error(
      options.app === "host"
        ? "Installed host cannot execute from source code."
        : "Source CLI code cannot claim the installed runtime lane.",
    );
  }
  if (options.noRevit && lane !== "dev")
    throw Error("--no-revit is available only for the dev host.");

  if (explicitRuntimeRoot && !isAbsolute(explicitRuntimeRoot)) {
    throw Error(
      `PE_HOST_RUNTIME_ROOT must be an absolute path (got ${JSON.stringify(explicitRuntimeRoot)}).`,
    );
  }

  const checkoutRoot = bundled
    ? checkoutRootFrom(process.execPath)
    : (checkoutRootFrom(import.meta.dirname) ??
      (pluginEntry ? checkoutRootFrom(pluginEntry) : null) ??
      (explicitRuntimeRoot ? checkoutRootFrom(explicitRuntimeRoot) : null));
  if (lane === "dev" && !checkoutRoot && !explicitRuntimeRoot) {
    throw Error(
      bundled
        ? "A packaged dev runtime must execute from a Pe.Tools checkout."
        : "Source CLI code requires its actual Pe.Tools checkout.",
    );
  }
  const sourceRoot =
    lane === "dev"
      ? (checkoutRoot ?? (explicitRuntimeRoot ? resolve(explicitRuntimeRoot) : null))
      : null;
  if (lane === "installed" && process.env[sourceRootVariable]?.trim())
    throw Error("An installed runtime cannot claim a checkout source root.");

  // This shared context runs in packaged Host, Pea, and T3-hosted `pe-plugin.mjs`: detect
  // `Pe.Host.exe` and plugin-hosted processes as `host` so they never throw as `pea`.
  const installedApp = options.app ?? (isHostExecutable || pluginHosted ? "host" : "pea");
  let installedRoot: string | null = null;
  if (lane === "installed") {
    if (explicitRuntimeRoot) {
      installedRoot = resolve(explicitRuntimeRoot);
    } else if (bundled) {
      installedRoot = installedRuntimeRoot(installedApp);
    } else if (isHostExecutable) {
      installedRoot = installedRuntimeRoot("host", process.execPath, true);
    } else if (inferredPluginInstallRoot) {
      installedRoot = inferredPluginInstallRoot;
    } else {
      throw Error(
        `Installed ${installedApp} plugin requires an SDK install manifest or PE_HOST_RUNTIME_ROOT.`,
      );
    }
  }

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
  if (lane === "dev" && !explicitRuntimeRoot) {
    const cwdRoot = checkoutRootFrom(process.cwd());
    for (const candidate of [
      process.env[sourceRootVariable]?.trim(),
      hostSpawned || isPluginHost ? null : cwdRoot,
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
  const explicitRuntimeRoot = process.env.PE_HOST_RUNTIME_ROOT?.trim();
  if (explicitRuntimeRoot) {
    const rootPath = resolve(explicitRuntimeRoot);
    useHomesConfig(homesConfigKind.in(stateTree(rootPath)));
    return { ...owner, rootPath };
  }
  return { ...owner, rootPath: productRoot(owner) };
}

/** This runtime's state root, from the owner it resolved (never a default). */
export const runtimeRoot = (): string => resolveRuntimeOwner().rootPath;
