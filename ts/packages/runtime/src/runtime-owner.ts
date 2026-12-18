import {
  HOST_CONTEXT_VARIABLE,
  hostProcessIdentity,
  productIdentity,
  productInstallLayout,
} from "@pe/host-contracts/contracts";
import {
  homesConfigKind,
  insideTestRoot,
  useHomesConfig,
} from "@pe/host-contracts/node/product-paths";
import { normalizeSourceRoot } from "@pe/host-contracts/node/service-credentials";
import {
  checkoutRootFrom,
  hostServiceName,
  productRoot,
  runtimeOwnerRejection,
  stateTree,
} from "@pe/host-contracts/node/service-identity";
import { productPath } from "@pe/host-contracts/node/windows-path";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

import type { HostLane } from "@pe/host-contracts/runtime-owner";

/** Spawn plumbing: a supervisor tells the host it just spawned which checkout it serves. */
const sourceRootVariable = "PE_TOOLS_SOURCE_ROOT";

/** An installed app runs on the shared, manifest-declared Node image. */
function installedNodeRoot(executablePath = process.execPath): string | null {
  const path = productPath(executablePath);
  const node = productInstallLayout["VersionedApp:runtime"];
  const root = path.resolve(executablePath, ...node.split("/").map(() => ".."));
  if (normalizeSourceRoot(path.join(root, node)) !== normalizeSourceRoot(executablePath))
    return null;
  const manifest = path.join(root, "product.payloads.json");
  if (!existsSync(manifest)) throw Error(`Installed Node has no SDK install manifest: ${manifest}`);
  const decoded: unknown = JSON.parse(readFileSync(manifest, "utf8"));
  if (
    typeof decoded !== "object" ||
    decoded === null ||
    !("product" in decoded) ||
    decoded.product !== productIdentity.productName ||
    !("vendor" in decoded) ||
    decoded.vendor !== productIdentity.vendorName
  )
    throw Error(`Installed Node manifest '${manifest}' names another product.`);
  return insideTestRoot(root);
}

/** Both launchers use one Node image. The entry script selects the app and its adjacent assets. */
function installedNodeApp() {
  const root = installedNodeRoot();
  if (!root) return null;
  const path = productPath(root);
  const host = path.dirname(path.join(root, productInstallLayout["VersionedApp:host"]));
  const pea = path.dirname(path.join(root, productInstallLayout["VersionedApp:pea"]));
  const t3 = path.join(root, productInstallLayout["VersionedApp:t3"]);
  const script = normalizeSourceRoot(process.argv[1] ?? "");
  const plugin = process.env.T3CODE_PLUGIN_ENTRY?.trim();
  if (
    plugin &&
    normalizeSourceRoot(plugin) === normalizeSourceRoot(path.join(host, "pe-plugin.mjs")) &&
    script === normalizeSourceRoot(t3)
  )
    return { root, app: "host" as const, directory: host };
  if (script === normalizeSourceRoot(path.join(pea, "main.mjs")))
    return { root, app: "pea" as const, directory: pea };
  throw Error("Installed Node must execute an app from its SDK install.");
}

export type ResolveRuntimeOwnerOptions = {
  /** Require PE_LANE (or PE_HOST_LANE) to be explicitly configured ('dev' or 'installed') rather than defaulting. */
  readonly requireConfiguredLane?: boolean;
  /** Require the installed app to have this role. */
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

/** Resolve the checkout or installed payload from the modules and executable that actually run. */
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
  // Departs from "operator cwd picks the checkout": a host-spawned child (the Pea MCP server) carries
  // the host's URL and context, so the host already named the runtime, and the harness's cwd (its
  // world root) may sit in any checkout. The source-root variable and checkout location still hold.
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
