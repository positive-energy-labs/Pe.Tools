/**
 * The host's file inputs (ADR 0031 rule 1): the firm files, and each home a product reads itself. A
 * body reads them through this service so a test or a recording can answer instead of the disk. A
 * firm file is kept as read (absent, unreadable, or its JSON); `ctx.firm` decodes it against the
 * owner's schema and seed, so the recording holds the input, never a derived fallback.
 */
import { Context, Effect, Layer } from "effect";
import type { z } from "zod";
import { createHash } from "node:crypto";
import { existsSync, watch } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { firmSettingsDir, homes } from "@pe/host-contracts/node/product-paths";
import type { Home } from "@pe/host-contracts/homes";
import type { HomeRoot } from "@pe/host-contracts/storage-types";
import { firmOwner, type FirmFile } from "./firm-file.ts";
import { readSettingsFile } from "./settings-files.ts";

/**
 * The desktop `ContentStore`'s opaque id for a home root (`apps/host/src/local/content-store.ts`
 * mints the same): a hash of tier and resolved root, so no OS path is ever stored.
 */
export const desktopHomeId = (tier: string, root: string) =>
  `home_${createHash("sha256")
    .update(`${tier}\0${resolve(root)}`)
    .digest("hex")
    .slice(0, 16)}`;

/**
 * A home whose files the kernel cannot read as cells: its product's reader, given every tier's
 * home. `implement()` takes one for each declared home file that names no cell path.
 */
export type HomeReader<T = unknown> = {
  /** The recorded input name. Recordings pin it, so it does not follow a rename of the home. */
  readonly name: string;
  readonly schema: z.ZodType<T>;
  readonly read: (homes: readonly Home[], bindHome: (home: Home) => HomeRoot) => Promise<T>;
};
export type DeclaredHomeReader<T = unknown> = HomeReader<T> & { readonly directory: string };
export type HomeReaderInput =
  | Readonly<Record<string, DeclaredHomeReader>>
  | ReadonlyArray<readonly [string, DeclaredHomeReader]>;

function buildReaderLookup(
  input: HomeReaderInput | undefined,
): ReadonlyMap<string, DeclaredHomeReader> {
  const lookup = new Map<string, DeclaredHomeReader>();
  if (!input) return lookup;
  const entries = Array.isArray(input) ? input : Object.entries(input);
  for (const [home, reader] of entries) {
    if (lookup.has(home)) throw Error(`Home '${home}' already has a reader`);
    lookup.set(home, reader);
  }
  return lookup;
}
/**
 * Node filesystem source for reading product-owned home directories (such as `Catalogs/`).
 * Keeps `node:*` FS/path access inside `@pe/host-internal` so product hosts stay zero-Node.
 */
const isContainedIn = (base: string, candidate: string): boolean => {
  const rel = relative(base, candidate);
  return Boolean(rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

export const desktopHomeDirectorySource = {
  async listCatalogFolders(
    home: Home,
    rootName: string,
  ): Promise<{ readonly folders: readonly string[]; readonly error?: string }> {
    const root = join(home.root, rootName);
    try {
      const homeBase = await realpath(home.root);
      const realRoot = await realpath(root);
      if (!isContainedIn(homeBase, realRoot)) return { folders: [] };
      const entries = await readdir(realRoot, { withFileTypes: true });
      const folders: string[] = [];
      for (const entry of entries) {
        if ((!entry.isDirectory() && !entry.isSymbolicLink()) || entry.name.startsWith("."))
          continue;
        const realEntry = await realpath(join(realRoot, entry.name)).catch(() => null);
        if (!realEntry || !isContainedIn(homeBase, realEntry)) continue;
        const info = await stat(realEntry).catch(() => null);
        if (!info?.isDirectory()) continue;
        folders.push(entry.name);
      }
      return { folders: folders.sort((a, b) => a.localeCompare(b)) };
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String((error as { code?: unknown }).code)
          : "";
      if (code === "ENOENT" || code === "ENOTDIR") return { folders: [] };
      return {
        folders: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  },

  async listFolderFiles(
    home: Home,
    rootName: string,
    folder: string,
  ): Promise<ReadonlySet<string>> {
    const homeBase = await realpath(home.root).catch(() => null);
    if (!homeBase) return new Set();
    const folderPath = join(home.root, rootName, folder);
    const dir = await realpath(folderPath).catch(() => null);
    if (!dir || !isContainedIn(homeBase, dir)) return new Set();
    const files = new Set<string>();
    const visitedDirs = new Set<string>([dir]);
    const walk = async (current: string) => {
      const entries = await readdir(current, { withFileTypes: true });
      for (const entry of entries) {
        const full = join(current, entry.name);
        const real = await realpath(full).catch(() => null);
        if (!real || !isContainedIn(homeBase, real)) continue;
        const child = relative(dir, real);
        if (!child || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) {
          continue;
        }
        const info = await stat(real).catch(() => null);
        if (!info) continue;
        if (info.isDirectory()) {
          if (visitedDirs.has(real)) continue;
          visitedDirs.add(real);
          await walk(real);
        } else if (info.isFile()) {
          const posixChild = child.split(sep).join("/");
          files.add(`${rootName}/${folder}/${posixChild}`);
        }
      }
    };
    await walk(dir);
    return files;
  },

  async readFileBytes(home: Home, relPath: string): Promise<Uint8Array | null> {
    const segments = relPath.split("/").filter(Boolean);
    if (segments.length === 0) return null;
    const base = await realpath(home.root).catch(() => resolve(home.root));
    const target = resolve(base, ...segments);
    const real = await realpath(target).catch(() => null);
    if (!real) return null;
    const rel = relative(base, real);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    try {
      const buf = await readFile(real);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String((error as { code?: unknown }).code)
          : "";
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      throw error;
    }
  },
};

const requireReader = (readers: ReadonlyMap<string, DeclaredHomeReader>, home: string) => {
  const reader = readers.get(home);
  if (!reader) throw Error(`Home '${home}' has no reader on this host`);
  return reader;
};

/**
 * Firm files are the firm tier of a tiered value (ADR 0037 rule 8), at
 * `<firm home>/Settings/<owner>.json`; null on a machine with no firm home.
 */
export const firmRootPath = (): string | null => firmSettingsDir();
/** One owner's firm file, through the one settings-file reader (`tiered-settings.ts`); a malformed file is a visible error. */
function readFirmFile(root: string | null, owner: string): FirmFile {
  // No firm home: the file has no home, so the read refuses rather than seeding silently.
  if (root === null) return { refused: "no-shared-root" };
  const path = join(root, `${firmOwner.parse(owner)}.json`);
  const { sha256: _sha256, ...file } = readSettingsFile(path);
  return { path, ...file };
}
const readFirmRoot = async (root: string | null) => {
  if (root === null) return [];
  const names = await readdir(root).catch(() => [] as string[]);
  const owners = names.filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5));
  return Promise.all(
    owners
      .filter((owner) => firmOwner.safeParse(owner).success)
      .map((owner) => readFirmFile(root, owner)),
  );
};

export class HomeFiles extends Context.Service<
  HomeFiles,
  {
    readonly firm: (owner: string) => Effect.Effect<FirmFile>;
    /** A product-read home across every tier, with the project home `pointer` names. */
    readonly home: (name: string, pointer: string | null | undefined) => Effect.Effect<unknown>;
    readonly subscribe?: (changed: (name: string) => void) => () => void;
  }
>()("pe/HomeFiles") {
  static readonly layer = (
    bindHome: (home: Home) => HomeRoot,
    roots: {
      readonly firm: string | null | (() => string | null);
      readonly homes: (pointer?: string | null) => readonly Home[];
      readonly ready?: (pointer?: string | null) => Promise<void>;
      readonly observeHomes?: (changed: () => void) => () => void;
      readonly readers?: HomeReaderInput;
    } = {
      firm: firmRootPath,
      homes: (pointer) => homes(pointer ? { pointer } : undefined),
    },
  ) => {
    const firmRoot = () => (typeof roots.firm === "function" ? roots.firm() : roots.firm);
    const readers = buildReaderLookup(roots.readers);
    return Layer.succeed(HomeFiles, {
      firm: (owner) => Effect.sync(() => readFirmFile(firmRoot(), owner)),
      home: (name, pointer) =>
        Effect.promise(async () => {
          await roots.ready?.(pointer);
          return requireReader(readers, name).read(roots.homes(pointer), bindHome);
        }),
      subscribe: (changed) => {
        const watchInputs = (homes: readonly Home[]) => {
          const stops = [
            ["firm", firmRoot()] as const,
            ...[...readers].flatMap(([name, { directory }]) =>
              homes.map((home) => [name, join(home.root, directory)] as const),
            ),
          ].map(([name, path]) => {
            // A filesystem hint (including an ancestor change) is not a changed input.
            // Compare the producer's answer so absent files and access metadata stay quiet.
            const read =
              name === "firm"
                ? async () => {
                    const root = firmRoot();
                    return { root, files: await readFirmRoot(root) };
                  }
                : () => requireReader(readers, name).read(homes, bindHome);
            let closed = false;
            let value: string | undefined;
            const failed = (error: unknown) => {
              console.warn(`Could not refresh ${name} files: ${String(error)}`);
              return value;
            };
            let previous = read()
              .then((next) => (value = JSON.stringify(next)))
              .catch(failed);
            let watchedPath = path;
            let watcher: ReturnType<typeof watch> | undefined;
            const refresh = () => {
              previous = previous
                .then(async (before) => {
                  if (closed) return before;
                  if (name === "firm" && firmRoot() !== watchedPath) bind(firmRoot());
                  const next = JSON.stringify(await read());
                  if (!closed && next !== before) changed(name);
                  return (value = next);
                })
                .catch(failed);
            };
            // Watch an existing ancestor: absence, directory creation and atomic replacement still notify.
            const bind = (path: string | null) => {
              if (path === null) {
                watchedPath = path;
                return;
              }
              let base = dirname(resolve(path));
              while (!existsSync(base) && dirname(base) !== base) base = dirname(base);
              const nextWatcher = watch(
                base,
                { recursive: true, persistent: false },
                (_event, file) => {
                  const changedPath = file === null ? null : resolve(base, file.toString());
                  const child = changedPath === null ? "" : relative(resolve(path), changedPath);
                  const ancestor = changedPath === null ? "" : relative(changedPath, resolve(path));
                  if (
                    changedPath === null ||
                    child === "" ||
                    (!child.startsWith(`..${sep}`) && child !== "..") ||
                    (!ancestor.startsWith(`..${sep}`) && ancestor !== "..")
                  )
                    refresh();
                },
              );
              nextWatcher.on("error", () => changed(name));
              watcher?.close();
              watcher = nextWatcher;
              watchedPath = path;
            };
            bind(path);
            // A missing drive supplies no filesystem hints. Retry on the firm probe cadence.
            const probe =
              name === "firm"
                ? setInterval(() => {
                    if (firmRoot() !== watchedPath) refresh();
                  }, 30_001)
                : undefined;
            probe?.unref();
            return () => {
              closed = true;
              clearInterval(probe);
              watcher?.close();
            };
          });
          return () => stops.forEach((stop) => stop());
        };
        const initial = roots.homes();
        let snapshot = JSON.stringify(initial);
        let firm = firmRoot();
        let stop = watchInputs(initial);
        const unobserve = roots.observeHomes?.(() => {
          const current = roots.homes();
          const next = JSON.stringify(current);
          if (next === snapshot) return;
          snapshot = next;
          stop();
          stop = watchInputs(current);
          const nextFirm = firmRoot();
          if (nextFirm !== firm) changed("firm");
          firm = nextFirm;
          for (const name of readers.keys()) changed(name);
        });
        return () => {
          unobserve?.();
          stop();
        };
      },
    });
  };
}
