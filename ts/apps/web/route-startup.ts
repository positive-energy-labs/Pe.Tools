import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

/** A closure member id is a portable name that still resolves to one file, so a receipt can re-read
 * its bytes. A checkout source is named by its path under the checkout. An installed package that
 * pnpm keeps in its shared store (`enableGlobalVirtualStore`) lives outside the checkout, and is
 * named by its path under that store. A file under neither root has no portable name: refused. */
const storeId = "pnpm-store:";
const within = (base: string, path: string) => {
  const rel = relative(base, path).replaceAll("\\", "/");
  return rel === ".." || rel.startsWith("../") || isAbsolute(rel) ? undefined : rel;
};
const stores = new Map<string, string>();
/** pnpm records where this install keeps packages in node_modules/.modules.yaml, written as JSON:
 * an absolute path on Windows, one relative to node_modules elsewhere. The bundler reports real
 * paths, so a store reached through a link or a mapped drive is resolved to its real folder too. */
export function routePackageStore(root: string) {
  let store = stores.get(root);
  if (!store) {
    const modules = resolve(root, "ts/node_modules");
    const record = join(modules, ".modules.yaml");
    if (!existsSync(record))
      throw Error(
        `No install record at ${record}: run \`vp i --frozen-lockfile --prefer-offline\` from ts`,
      );
    const state = JSON.parse(readFileSync(record, "utf8"));
    stores.set(root, (store = realpathSync(resolve(modules, state.virtualStoreDir))));
  }
  return store;
}
export function routeMemberId(root: string, store: string, path: string) {
  const local = within(root, path);
  if (local !== undefined) return local;
  const stored = within(store, path);
  if (stored === undefined) throw Error(`Source outside identity root: ${path}`);
  return storeId + stored;
}
export function routeMemberPath(root: string, id: string) {
  const base = id.startsWith(storeId) ? routePackageStore(root) : root;
  const path = resolve(base, id.startsWith(storeId) ? id.slice(storeId.length) : id);
  if (within(base, path) === undefined) throw Error(`Closure member outside its root: ${id}`);
  return path;
}

export interface RouteStartupProjection {
  readonly checkout: string;
  readonly sourceHash: string;
  readonly projections: Record<string, string>;
}

/** The one on-disk receipt (ignored build output) of the last full producer run. */
export const routeStartupReceiptPath = (root: string) =>
  resolve(root, "ts/apps/web/node_modules/.cache/route-projection.json");

export const routeStartupOwner = (root: string) => realpathSync(root).toLowerCase();

/** Include every discovery/resolution input: legacy graph imports can fall outside builtin closures. */
export function routeStartupSourceHash(root: string) {
  const files = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "ts", "examples"],
    { cwd: root, maxBuffer: 16 * 1024 * 1024 },
  )
    .toString()
    .split("\0")
    .filter(Boolean)
    .sort();
  if (!files.length) throw Error("Route startup requires checkout sources");
  const hash = createHash("sha256").update(JSON.stringify(process.versions)).update("\0");
  for (const file of files) {
    hash.update(file).update("\0");
    try {
      hash.update(readFileSync(resolve(root, file)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      hash.update("<deleted>");
    }
    hash.update("\0");
  }
  return hash.digest("hex");
}

/** Check resolved dependency bytes too, including ignored node_modules and fixture inputs. */
export function currentRouteStartupProjection(root: string, receipt: RouteStartupProjection) {
  try {
    if (
      !noIgnoredRouteInput(root) ||
      receipt.checkout !== routeStartupOwner(root) ||
      receipt.sourceHash !== routeStartupSourceHash(root)
    )
      return false;
    const closures = Object.entries(receipt.projections).filter(
      ([id]) =>
        id.endsWith("/source-closure.generated.json") ||
        id.endsWith("\\source-closure.generated.json"),
    );
    if (!closures.length) return false;
    const checked = new Map<string, string>();
    for (const [id, text] of Object.entries(receipt.projections)) {
      const path = relative(root, id);
      if (!isAbsolute(id) || path.startsWith("..") || isAbsolute(path) || typeof text !== "string")
        return false;
    }
    for (const [, text] of closures) {
      const { envelope } = JSON.parse(text);
      for (const member of [...envelope.modules, ...envelope.inputs]) {
        if (member.id.startsWith("virtual:") || member.id.startsWith("build:")) continue;
        const path = routeMemberPath(root, member.id);
        let actual = checked.get(path);
        if (!actual) {
          const bytes = readFileSync(path);
          actual = createHash("sha256")
            .update(
              /\.(?:[cm]?[jt]sx?|json|css|html|svg|txt|yaml|yml|toml|md|map)$/.test(path)
                ? bytes.toString("utf8").replaceAll("\r\n", "\n")
                : bytes,
            )
            .digest("hex");
          checked.set(path, actual);
        }
        if (actual !== member.sha256) return false;
      }
    }
    return true;
  } catch {
    // A missing, malformed or racing handoff is a cache miss; the producer remains authority.
    return false;
  }
}

/** The producer discovers route.ts and graph.ts on disk, including ignored files and folders.
 * Those inputs are invisible to the git inventory, so the receipt is off while one exists.
 * `git check-ignore` exits 1 when none of the paths is ignored. */
const noIgnoredRouteInput = (root: string) => {
  const paths = routeFolderCandidates(root)
    .flatMap((folder) => ["route.ts", "graph.ts"].map((name) => join(folder, name)))
    .filter(existsSync);
  return !paths.length || spawnSync("git", ["check-ignore", ...paths], { cwd: root }).status === 1;
};

const folders = (path: string) =>
  readdirSync(path, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => join(path, d.name));

/** Every directory a route may live in, absolute: each folder of `ts/apps/web/src`, and its `routes/<name>` folders, each
 * product's `web` (ADR 0046), then each `web/routes/<name>` of a product with several routes (ruling 6
 * of docs/features/routes/MAP.md). The producer, the host build and this receipt discover from this one list. */
export const routeFolderCandidates = (root: string) => {
  const products = resolve(root, "ts/products");
  const webs = existsSync(products) ? folders(products).map((product) => join(product, "web")) : [];
  const webAreas = folders(resolve(root, "ts/apps/web/src"));
  const routes = [...webAreas, ...webs].map((web) => join(web, "routes")).filter(existsSync);
  return [...webAreas, ...webs, ...routes.flatMap(folders)];
};

/** The stored receipt while it is still current, else undefined: the producer remains authority. */
export function readRouteStartupReceipt(root: string): RouteStartupProjection | undefined {
  try {
    const receipt = JSON.parse(
      readFileSync(routeStartupReceiptPath(root), "utf8"),
    ) as RouteStartupProjection;
    return currentRouteStartupProjection(root, receipt) ? receipt : undefined;
  } catch {
    return undefined;
  }
}

/** `sourceHash` is the hash taken BEFORE producing: an edit during the run, or a producer run that
 * rewrote tracked output, leaves no receipt rather than one the sources never matched. */
export function writeRouteStartupReceipt(
  root: string,
  sourceHash: string,
  projections: Record<string, string>,
) {
  if (!noIgnoredRouteInput(root) || routeStartupSourceHash(root) !== sourceHash) return;
  const path = routeStartupReceiptPath(root);
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}`;
  writeFileSync(
    temp,
    JSON.stringify({
      checkout: routeStartupOwner(root),
      sourceHash,
      projections,
    } satisfies RouteStartupProjection),
  );
  try {
    renameSync(temp, path);
  } catch {
    // Windows refuses a rename over a file another run has open. That run holds an equally fresh receipt.
    rmSync(temp, { force: true });
  }
}
