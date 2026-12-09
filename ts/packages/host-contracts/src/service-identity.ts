// Product service identity owns the product root and lane-to-name mapping.
// The SDK owns the worktree hash shared with its C# client.
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { filesystemPath, productPath } from "./windows-path.ts";
import {
  hostProcessIdentity,
  productIdentity,
  productInstallLayout,
  productPathNames,
} from "./contracts/product.ts";
import {
  documentsUserRoot,
  firmHome,
  insideTestRoot,
  useHomesConfig,
  homesConfigKind,
  type Home,
} from "./product-paths.ts";
import { mintStatePath } from "./store-paths.ts";
import {
  derivedIn,
  type DerivedDir,
  type HomeRoot,
  type StateDirectory,
  type StateRoot,
  type StatePath,
} from "./kinds.ts";
export {
  HOST_RUNTIME_SERVICE_HEADER,
  HOST_RUNTIME_SERVICE_QUERY,
  hostProcessIdentity,
} from "./contracts/product.ts";
import { normalizeSourceRoot, sourceServiceName } from "@pe/revit-client/pe-service";

export type HostLane = "dev" | "installed";

/** What a process was told about itself: by its parent's env/argv, the SDK, or its install manifest. */
export type RuntimeOwner = {
  readonly lane: HostLane;
  readonly sourceRoot: string | null;
  readonly installedRoot: string | null;
};

/**
 * Pure state root for a told owner: `<home>\.local-state` under a product home override, else the dev
 * checkout's `.artifacts/pe-tools`, else the install root itself. Machine state never lands at or
 * under a content home (ADR 0037 rule 6): `homes` is the home list, and every home in it fences.
 * The C# twin is `ProductPathing.StateRoot`; both suites assert `runtime-ownership.fixture.json`.
 */
export function stateRoot(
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
    // An override's `.local-state` sits in its own user home by design (an isolated run).
    if (home.tier === "user" && productHome?.trim()) continue;
    const fence = productPath(home.root.trim()).resolve(home.root.trim());
    if (containsPath(fence, root))
      throw Error(
        `Machine state root '${root}' cannot be at or under ${fenceNames[home.tier]} '${fence}'.`,
      );
  }
  return root;
}

function containsPath(root: string, child: string): boolean {
  const path = productPath(root);
  if (path !== productPath(child)) return false;
  const away = path.relative(root, child);
  return away !== ".." && !away.startsWith(`..${path.sep}`) && !path.isAbsolute(away);
}

// The words `runtime-ownership.fixture.json` pins for each fenced home.
const fenceNames = {
  user: "the user content root",
  project: "the project home",
  firm: productPathNames.sharedRootVariable,
} as const;

/** The owner's state root. Only an override can aim dev state at the installed namespace; that refuses. */
export function productRoot(owner: RuntimeOwner): string {
  const ownerRoot = owner.lane === "dev" ? owner.sourceRoot : owner.installedRoot;
  if (!ownerRoot) throw Error(`A ${owner.lane} runtime was not told its owner root.`);
  const override = process.env[productPathNames.productHomeVariable];
  // The homes known at process start. The default user home is named, never resolved: under a
  // test run it is only a fence, and resolving it would trip the isolation wire. A told firm
  // folder fences whether or not its marker proves it: state never lands on a named share.
  const told = process.env[productPathNames.sharedRootVariable]?.trim();
  const firm = told ? productPath(told).resolve(told) : firmHome().root;
  const root = stateRoot(owner.lane, ownerRoot, override, [
    ...(override?.trim() ? [] : [{ tier: "user" as const, root: documentsUserRoot() }]),
    ...(firm ? [{ tier: "firm" as const, root: firm }] : []),
  ]);
  if (owner.lane === "dev" && containsPath(osUserProductRoot(), root))
    throw Error(`Dev host cannot use installed product state '${root}'.`);
  insideTestRoot(root);
  // The fence above is drawn before the file is read: homes.json lives under this root, and its
  // writer refuses a home that holds the root, so a chosen home never moves or fences the state.
  useHomesConfig(homesConfigKind.in(stateTree(root)));
  return root;
}

/**
 * Where the machine keeps what no home may hold (homes freeze shape 7), all under the state
 * root's `state` folder, the one an MSI upgrade keeps. Pod and Page ids are unique across homes,
 * so no key names a home. Pinned by `runtime-ownership.fixture.json` `stateTree`.
 *
 * This is the one table that mints a machine-state path, and the only minter of the store's
 * `StateRoot` (routes CONTRACTS K-A2): a state kind makes its path from what this returns, and
 * nothing else joins a path onto `state`. A new machine-state location is a row here.
 */
export function stateTree(root: string): StateRoot & {
  directory(...segments: string[]): StateDirectory;
  home(home: Home): HomeRoot;
} {
  const state = (...segments: string[]) =>
    mintStatePath(productPath(root).join(root, productPathNames.stateDirectoryName, ...segments));
  const paths = {
    /** The `state` folder itself: every state kind's root. */
    state: state(),
    work: state("Work"),
    /** Page state, one folder per slug. */
    pages: state("Pages"),
    /** Run output, `<pod-id>\<run-id>`. */
    runs: state(productPathNames.runsDirectoryName),
    /** Where a run no pod owns writes. Not a pod id: an id cannot start with `_`. */
    podlessRuns: state(
      productPathNames.runsDirectoryName,
      productPathNames.podlessRunsDirectoryName,
    ),
    /** The write door's `blobRoot`: prior bytes rest in `sha256\<hash>` under it. */
    blobs: state(productPathNames.blobsDirectoryName),
    t3: state("T3"),
    agent: state("Agent"),
    /** Derived files of a source in no project home, `<key>.<sha256>` (the derived store's fallback). */
    derived: state(productPathNames.derivedDirectoryName),
    /** The copies Pea opens, so a person's own file is never her scratch. Model copies must not upload. */
    peaWork: state("pea-work"),
    /** The firm and user homes a person chose in Settings (`product-paths` `toldHome`). */
    homesConfig: state(productPathNames.homesConfigFileName),
    pluginDecisions: state("plugins.json"),
    shippedPods: state("shipped-pods"),
  };
  const machine: StateRoot = paths;
  return {
    ...paths,
    directory: (...segments: string[]): StateDirectory => stateDirectory(machine, ...segments),
    /** Bind a proven home to this machine, whose blob store keeps what a write into the home replaces. */
    home: (home: Home): HomeRoot => ({ ...home, machine }),
  };
}

/** Relative segments of a named row, obtained from the table instead of re-spelled by callers. */
export function stateSegments(row: keyof StateRoot): string[] {
  const layout = stateTree("");
  return filesystemPath.relative(layout.state, layout[row]).split(/[\\/]/).filter(Boolean);
}

/** Bind a table row to its machine, retaining the machine root. */
export function stateScope(machine: StateRoot, path: StatePath): StateDirectory {
  if (!containsPath(machine.state, path))
    throw Error(`State scope belongs to another machine: ${path}`);
  return { path, machine };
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

/**
 * The derived store (ADR 0037 rule 6): the `Derived` folder of the project home the caller names
 * (resolved from its target document's pointer, ADR 0064), so every person on that project finds
 * the same files; with none, this machine's `state\Derived`. Never the user home, never a temp folder.
 */
export function derivedFor(root: string, project: string | null): DerivedDir {
  const tree = stateTree(root);
  return derivedIn(project ? tree.home({ root: project, tier: "project" }) : tree);
}

/** OS-user product state namespace, independent of product-home overrides; test isolation still applies. */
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

/** The owner prefix every tray launch carries (`Pe.Host.Tray` Program.ParseOwner reads it); the tray never guesses. */
export function trayOwnerArguments(owner: RuntimeOwner): string[] {
  const root = owner.lane === "dev" ? owner.sourceRoot : owner.installedRoot;
  if (!root) throw Error(`A ${owner.lane} tray owner has no root.`);
  return ["--lane", owner.lane, "--root", root];
}

/** Product-owned temporary files follow the same lane as durable state. */
export const productScratchPath = (root: string): string => productPath(root).join(root, "scratch");

/** The owner's terminal context token, written by the host at start and read by the `pea` CLI. */
export const hostContextTokenPath = (root: string, serviceName: string): string =>
  productPath(root).join(root, "state", "service", `${serviceName}.context`);

/** An installed app runs on the shared, manifest-declared Node image. */
export function installedNodeRoot(executablePath = process.execPath): string | null {
  const path = productPath(executablePath);
  const node = `${productInstallLayout["LooseFiles:runtime"]}/node.exe`;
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
export function installedNodeApp() {
  const root = installedNodeRoot();
  if (!root) return null;
  const path = productPath(root);
  const host = path.dirname(path.join(root, productInstallLayout["VersionedApp:host"]));
  const pea = path.dirname(path.join(root, productInstallLayout["VersionedApp:pea"]));
  const t3 = path.join(root, productInstallLayout["LooseFiles:t3"], "dist", "bin.mjs");
  const script = normalizeSourceRoot(process.argv[1] ?? "");
  const plugin = process.env.T3CODE_PLUGIN_ENTRY?.trim();
  if (
    plugin &&
    normalizeSourceRoot(plugin) === normalizeSourceRoot(path.join(host, "pe-plugin.mjs")) &&
    [t3, path.join(host, "worker-entry.mjs")].some((entry) => script === normalizeSourceRoot(entry))
  )
    return { root, app: "host" as const, directory: host };
  if (
    ["main.mjs", "worker-entry.mjs"].some(
      (name) => script === normalizeSourceRoot(path.join(pea, name)),
    )
  )
    return { root, app: "pea" as const, directory: pea };
  throw Error("Installed Node must execute an app from its SDK install.");
}

/** Worktree-scoped dev-host name for a checkout root (SDK hash — byte-stable across languages). */
export function sourceHostServiceName(sourceRoot: string): string {
  return sourceServiceName(hostProcessIdentity.serviceName, sourceRoot);
}

/**
 * The dev frontend's preferred port for a checkout. The MAIN checkout (its `.git` is a directory) is
 * the dev lane's identity and keeps `DEV_LANE_FRONTEND_PORT`, the origin of the owner's installed
 * "Pe.Tools Dev" PWA. Every linked worktree (`.git` is a file) takes a stable slot in 5200-5999
 * derived from the same hash as its dev host's service name, so worktrees run beside main and each
 * other. Vite walks to the next free port on a collision; the host learns the origin that actually
 * bound (dev.ts), never this number.
 */
export const DEV_LANE_FRONTEND_PORT = 5175;
export const DEV_FRONTEND_PORTS = { first: 5200, count: 800 } as const;
export function devFrontendPort(sourceRoot: string): number {
  // An isolated product home shares the checkout; it takes any free port, never the owner's.
  if (process.env[productPathNames.productHomeVariable]?.trim()) return 0;
  if (statSync(filesystemPath.join(sourceRoot, ".git"), { throwIfNoEntry: false })?.isDirectory())
    return DEV_LANE_FRONTEND_PORT;
  const hash = /([0-9a-f]{8})[0-9a-f]*$/.exec(sourceHostServiceName(sourceRoot))?.[1];
  if (!hash) throw new Error("Dev host service name carries no checkout hash.");
  return DEV_FRONTEND_PORTS.first + (Number.parseInt(hash, 16) % DEV_FRONTEND_PORTS.count);
}

/**
 * The checkout's language roots, named once. C# mirror: `TsHostLauncher` (the one C# spelling of
 * the TS root). Everything else derives paths from a checkout root through these.
 */
export const checkoutLayout = { ts: "ts", dotnet: "dotnet" } as const;

/**
 * A Pe.Tools checkout root — the ONE dev identity input, hashed by host, MCP clients, pea, and the
 * C# launcher alike. A `.git` entry (dir in the main checkout, file in a linked worktree) with
 * `Pe.Tools.slnx` beside it. Walks up like git does, so identity follows where the WORK is.
 */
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

/** Windows per-user local application data directory, when set in the process environment. */
export const osLocalAppDataRoot = (): string | null => process.env.LOCALAPPDATA?.trim() || null;

/** Spawn plumbing: a supervisor tells the host it just spawned which checkout it serves. */
export const sourceRootVariable = "PE_TOOLS_SOURCE_ROOT";

/**
 * The service name for a host lane: the installed host is the one global name; a dev host derives a
 * stable worktree-scoped name from its checkout root, alongside that checkout's state root.
 */
export function hostServiceName(lane: HostLane, sourceRoot: string | null): string {
  if (lane === "installed") return hostProcessIdentity.serviceName;
  if (!sourceRoot) throw new Error("A dev host requires a source root for service identity.");
  return sourceHostServiceName(sourceRoot);
}

/** Ownership authorizes execution; matching ownership does not attest loaded code freshness. */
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
