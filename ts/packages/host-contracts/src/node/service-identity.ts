import type { HomeRoot, StateDirectory, StateRoot } from "../storage-types.ts";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import {
  hostProcessIdentity,
  productIdentity,
  productInstallLayout,
  productPathNames,
} from "../contracts/product.ts";
import type { Home } from "../homes.ts";
import type { HostLane, RuntimeOwner } from "../runtime-owner.ts";
import { mintStatePath } from "../store-paths.ts";
import {
  documentsUserRoot,
  firmHome,
  homesConfigKind,
  insideTestRoot,
  useHomesConfig,
} from "./product-paths.ts";
import { filesystemPath, productPath } from "./windows-path.ts";

import { credentialRegistry, reveal } from "../credential-read.ts";
import {
  normalizeSourceRoot,
  sourceServiceName,
  type ServiceTokenWrapper,
} from "@pe/revit-client/pe-service";

export {
  discoverServiceSync,
  formatProcessStartUtc,
  normalizeSourceRoot,
  parseProcessStartUtcToTicks,
  sourceServiceName,
  type ServiceToken,
} from "@pe/revit-client/pe-service";
export { discoverPublicSessionsDetailed } from "@pe/revit-client/session-discovery";

export const wrapServiceToken: ServiceTokenWrapper = (token, sourcePath) => {
  if (!token) return () => "";
  const secret = credentialRegistry.read(`service:${sourcePath ?? "local"}`, () => token);
  return () => reveal(secret);
};

function stateRoot(
  lane: HostLane,
  ownerRoot: string,
  productHome?: string,
  homes: readonly Home[] = [],
): string {
  if (!productPath(ownerRoot).isAbsolute(ownerRoot))
    throw Error(`A ${lane} runtime needs an absolute owner root.`);
  if (lane === "installed" && productHome?.trim())
    throw Error(`An installed runtime does not run under ${productPathNames.productHomeVariable}.`);
  const configured = productHome?.trim() || ownerRoot;
  const path = productPath(configured);
  const stateOwner = path.resolve(configured);
  const root = productHome?.trim()
    ? path.join(stateOwner, productPathNames.localStateDirectoryName)
    : lane === "dev"
      ? path.join(stateOwner, ".artifacts", "pe-tools")
      : ownerRoot;
  for (const home of homes) {
    if (home.tier === "user" && productHome?.trim()) continue;
    const fence = productPath(home.root.trim()).resolve(home.root.trim());
    if (containsPath(fence, root))
      throw Error(
        `Machine state root '${root}' cannot be at or under ${fenceNames[home.tier]} '${fence}'.`,
      );
  }
  return root;
}

export function containsPath(root: string, child: string): boolean {
  const path = productPath(root);
  if (path !== productPath(child)) return false;
  const away = path.relative(root, child);
  return away !== ".." && !away.startsWith(`..${path.sep}`) && !path.isAbsolute(away);
}

const fenceNames = {
  user: "the user content root",
  project: "the project home",
  firm: productPathNames.sharedRootVariable,
} as const;

export function productRoot(owner: RuntimeOwner): string {
  const ownerRoot = owner.lane === "dev" ? owner.sourceRoot : owner.installedRoot;
  if (!ownerRoot) throw Error(`A ${owner.lane} runtime was not told its owner root.`);
  const override = process.env[productPathNames.productHomeVariable];
  const told = process.env[productPathNames.sharedRootVariable]?.trim();
  const firm = told ? productPath(told).resolve(told) : firmHome().root;
  const root = stateRoot(owner.lane, ownerRoot, override, [
    ...(override?.trim() ? [] : [{ tier: "user" as const, root: documentsUserRoot() }]),
    ...(firm ? [{ tier: "firm" as const, root: firm }] : []),
  ]);
  if (owner.lane === "dev" && containsPath(osUserProductRoot(), root))
    throw Error(`Dev host cannot use installed product state '${root}'.`);
  insideTestRoot(root);
  useHomesConfig(homesConfigKind.in(stateTree(root)));
  return root;
}

export function stateTree(root: string): StateRoot & {
  directory(...segments: string[]): StateDirectory;
  home(home: Home): HomeRoot;
} {
  const state = (...segments: string[]) =>
    mintStatePath(productPath(root).join(root, productPathNames.stateDirectoryName, ...segments));
  const paths = {
    state: state(),
    work: state("Work"),
    runs: state(productPathNames.runsDirectoryName),
    podlessRuns: state(
      productPathNames.runsDirectoryName,
      productPathNames.podlessRunsDirectoryName,
    ),
    blobs: state(productPathNames.blobsDirectoryName),
    agent: state("Agent"),
    derived: state(productPathNames.derivedDirectoryName),
    peaWork: state("pea-work"),
    homesConfig: state(productPathNames.homesConfigFileName),
    pluginDecisions: state("plugins.json"),
    shippedPods: state("shipped-pods"),
  };
  const machine: StateRoot = paths;
  return {
    ...paths,
    directory: (...segments: string[]): StateDirectory => stateDirectory(machine, ...segments),
    home: (home: Home): HomeRoot => ({ ...home, machine }),
  };
}

export function stateDirectory(
  root: StateRoot | StateDirectory,
  ...segments: string[]
): StateDirectory {
  for (const segment of segments)
    if (!segment || segment === "." || segment === ".." || /[\\\\/]/.test(segment))
      throw Error(`Invalid state directory segment: ${segment}`);
  const folder = "path" in root ? root.path : root.state;
  return {
    path: mintStatePath(productPath(folder).join(folder, ...segments)),
    machine: "machine" in root ? root.machine : root,
  };
}

export function devT3Home(checkout: string): string {
  const { basename, join, resolve } = filesystemPath;
  const machine =
    process.platform === "win32"
      ? (process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"))
      : process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  const owner = resolve(checkout);
  const key = createHash("sha256")
    .update(process.platform === "win32" ? owner.toLowerCase() : owner)
    .digest("hex")
    .slice(0, 12);
  return insideTestRoot(join(machine, "pe-tools-dev", "t3", `${basename(owner)}-${key}`));
}

export function osUserProductRoot(): string {
  const { join } = filesystemPath;
  return insideTestRoot(
    join(
      process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"),
      productIdentity.vendorName,
      productIdentity.productName,
    ),
  );
}

export const productScratchPath = (root: string): string => productPath(root).join(root, "scratch");

export const hostContextTokenPath = (root: string, serviceName: string): string =>
  productPath(root).join(root, "state", "service", `${serviceName}.context`);

function installedNodeRoot(executablePath = process.execPath): string | null {
  const path = productPath(executablePath);
  const node = productInstallLayout["VersionedApp:runtime"];
  const root = path.resolve(executablePath, ...node.split("/").map(() => ".."));
  if (normalizeSourceRoot(path.join(root, node)) !== normalizeSourceRoot(executablePath))
    return null;
  const manifest = path.join(root, productPathNames.installManifestFileName);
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

export function installedNodeApp() {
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
    return { root, app: "host" as const, nativeDirectory: host };
  if (script === normalizeSourceRoot(path.join(pea, "main.mjs")))
    return { root, app: "pea" as const, nativeDirectory: host };
  return { root, app: "pod" as const, nativeDirectory: host };
}

export function podSdkDirectory(): string {
  const { join } = filesystemPath;
  const checkout = checkoutRootFrom(import.meta.dirname);
  const sdk = join(
    installedNodeApp()?.nativeDirectory ?? join(checkout ?? "", "ts", "apps", "host", "dist"),
    "sdk",
  );
  if (!existsSync(sdk))
    throw Error(`Pod TypeScript needs the SDK at ${sdk}. Build it: pnpm --dir ts/apps/host build`);
  return sdk;
}

export const podTsconfigPath = "C:/ProgramData/Positive Energy/Pe.Tools/tsconfig.pod.json";

export function podNodeArgs(file: string): string[] {
  const sdk = podSdkDirectory();
  const hook = `import{registerHooks}from"node:module";registerHooks({resolve(s,c,n){const m=/^@pe\\/([^/]+)(?:\\/(.+))?$/.exec(s);return n(m?new URL(m[1]+"/"+(m[2]??"index")+".mjs",${JSON.stringify(`${pathToFileURL(sdk).href}/`)}).href:s,c)}})`;
  return ["--import", `data:text/javascript,${encodeURIComponent(hook)}`, file];
}

function sourceHostServiceName(sourceRoot: string): string {
  return sourceServiceName(hostProcessIdentity.serviceName, sourceRoot);
}

const DEV_LANE_FRONTEND_PORT = 5175;
const DEV_FRONTEND_PORTS = { first: 5200, count: 800 } as const;
export function devFrontendPort(sourceRoot: string): number {
  if (process.env[productPathNames.productHomeVariable]?.trim()) return 0;
  if (statSync(filesystemPath.join(sourceRoot, ".git"), { throwIfNoEntry: false })?.isDirectory())
    return DEV_LANE_FRONTEND_PORT;
  const hash = /([0-9a-f]{8})[0-9a-f]*$/.exec(sourceHostServiceName(sourceRoot))?.[1];
  if (!hash) throw new Error("Dev host service name carries no checkout hash.");
  return DEV_FRONTEND_PORTS.first + (Number.parseInt(hash, 16) % DEV_FRONTEND_PORTS.count);
}

export function checkoutRootFrom(start: string): string | null {
  const { dirname, join, resolve } = filesystemPath;
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, ".git")) && existsSync(join(dir, "Pe.Tools.slnx"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function runtimeOwnerRejection(
  expected: {
    lane: HostLane;
    sourceRoot: string | null;
    serviceName: string;
    installedRoot?: string | null;
  },
  actual: {
    lane?: string | null;
    sourceRoot?: string | null;
    serviceName?: string | null;
    installedRoot?: string | null;
  },
): string | null {
  if (actual.lane !== expected.lane)
    return `Runtime lane '${actual.lane ?? "unknown"}' does not match '${expected.lane}'.`;
  if (actual.serviceName !== expected.serviceName)
    return `Runtime service '${actual.serviceName ?? "unknown"}' does not match '${expected.serviceName}'.`;
  if (expected.lane === "dev") {
    if (
      !actual.sourceRoot ||
      !expected.sourceRoot ||
      normalizeSourceRoot(actual.sourceRoot) !== normalizeSourceRoot(expected.sourceRoot)
    )
      return `Runtime checkout '${actual.sourceRoot ?? "unknown"}' does not match '${expected.sourceRoot}'.`;
    if (actual.installedRoot) return "Checkout runtime must not report an installation root.";
  } else {
    if (actual.sourceRoot) return "Installed runtime must not report a checkout source root.";
    if (
      !expected.installedRoot ||
      !actual.installedRoot ||
      normalizeSourceRoot(actual.installedRoot) !== normalizeSourceRoot(expected.installedRoot)
    )
      return `Runtime installation '${actual.installedRoot ?? "unknown"}' does not match '${expected.installedRoot ?? "unknown"}'.`;
  }
  return null;
}
