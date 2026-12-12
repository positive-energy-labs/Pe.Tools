/**
 * The host's file inputs (ADR 0031 rule 1): the firm files, and each home a product reads itself. A
 * body reads them through this service so a test or a recording can answer instead of the disk. A
 * firm file is kept as read (absent, unreadable, or its JSON); `ctx.firm` decodes it against the
 * owner's schema and seed, so the recording holds the input, never a derived fallback.
 */
import { Context, Effect, Layer, Schema } from "effect";
import type { z } from "zod";
import { existsSync, watch } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DoorFailure } from "./request-contracts.d.ts";
import { firmSettingsDir, homes } from "@pe/host-contracts/node/product-paths";
import type { Home } from "@pe/host-contracts/homes";
import type { HomeRoot } from "@pe/host-contracts/storage-types";
import { firmFileSchema, firmOwner, type FirmFile } from "./reads/evaluator.ts";
import { readSettingsFile } from "./settings-files.ts";
// The desktop home id (one formula for `ContentStore`, migration 0004 and the app's Homes door).
export { desktopHomeId } from "./sqlite/pe-db.migrations.ts";
import {
  captureSelector,
  replaySelector,
  type SelectRecorded,
  type RecordingReader,
  type RecordingWriter,
  type TakingObserver,
} from "./input-recording.ts";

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
type Declared = HomeReader & { readonly directory: string };
const readers = new Map<string, Declared>();
/**
 * Called by `implement()` for the product that owns the home. `home` is the home's `key`, so each
 * home has one reader under any name a product gives it.
 */
export function declareHome(home: string, reader: Declared) {
  if (readers.has(home)) throw Error(`Home '${home}' already has a reader`);
  readers.set(home, reader);
}
/**
 * Node filesystem source for reading product-owned home directories (such as `Catalogs/`).
 * Keeps `node:*` FS/path access inside `@pe/host-internal` so product hosts stay zero-Node.
 */
export const desktopHomeDirectorySource = {
  async listCatalogFolders(
    home: Home,
    rootName: string,
  ): Promise<{ readonly folders: readonly string[]; readonly error?: string }> {
    const root = join(home.root, rootName);
    try {
      const entries = await readdir(root, { withFileTypes: true });
      const folders: string[] = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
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
    const folderPath = join(home.root, rootName, folder);
    const dir = await realpath(folderPath);
    const files = new Set<string>();
    const visitedDirs = new Set<string>([dir]);
    const walk = async (current: string) => {
      const entries = await readdir(current, { withFileTypes: true });
      for (const entry of entries) {
        const full = join(current, entry.name);
        const real = await realpath(full).catch(() => null);
        if (!real) continue;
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
    if (segments.length === 0 || segments.some((s) => s === "." || s === "..")) return null;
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

export const isProductHome = (home: string) => readers.has(home);
const declared = (home: string) => {
  const reader = readers.get(home);
  if (!reader) throw Error(`Home '${home}' has no reader on this host`);
  return {
    ...reader,
    input: { kind: "files", file: reader.name } as const,
    // A recorded input decodes only if it is still that input.
    codec: Schema.declare((u): u is unknown => reader.schema.safeParse(u).success),
  };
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

const firmCodec = Schema.declare((u): u is FirmFile => firmFileSchema.safeParse(u).success);
const FIRM = { kind: "files", file: "firm" } as const;
// A home taking names its project pointer; a document-free taking keeps the host-root scope.
const SCOPE = "{}";
const homeScope = (pointer?: string | null) => (pointer ? JSON.stringify({ pointer }) : SCOPE);
const firmScope = (owner: string) => JSON.stringify({ owner });

const homeSelectors = (
  select: SelectRecorded,
  live?: HomeFiles["Service"],
): HomeFiles["Service"] => {
  const owner = () => {
    if (!live) throw Error("Recorded home files cannot use the live owner");
    return live;
  };
  return {
    subscribe: live?.subscribe,
    home: (name, pointer) =>
      Effect.suspend(() => {
        const { input, codec } = declared(name);
        return select(
          () => ({ input, scope: homeScope(pointer) }),
          codec,
          () => owner().home(name, pointer),
        );
      }),
    firm: (ownerName) =>
      select(
        () => ({ input: FIRM, scope: firmScope(ownerName) }),
        firmCodec,
        () => owner().firm(ownerName),
      ),
  };
};

export class HomeFiles extends Context.Service<
  HomeFiles,
  {
    readonly firm: (owner: string) => Effect.Effect<FirmFile, DoorFailure>;
    /** A product-read home across every tier, with the project home `pointer` names. */
    readonly home: (
      name: string,
      pointer: string | null | undefined,
    ) => Effect.Effect<unknown, DoorFailure>;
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
    } = {
      firm: firmRootPath,
      homes: (pointer) => homes(pointer ? { pointer } : undefined),
    },
  ) => {
    const firmRoot = () => (typeof roots.firm === "function" ? roots.firm() : roots.firm);
    return Layer.succeed(HomeFiles, {
      firm: (owner) => Effect.sync(() => readFirmFile(firmRoot(), owner)),
      home: (name, pointer) =>
        Effect.promise(async () => {
          await roots.ready?.(pointer);
          return declared(name).read(roots.homes(pointer), bindHome);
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
                : () => declared(name).read(homes, bindHome);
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
  /** The live files, each read kept as a taking: absence, fallback and findings included. */
  static readonly capturing = (writer: RecordingWriter, observed?: TakingObserver) =>
    Layer.effect(
      HomeFiles,
      Effect.map(Effect.service(HomeFiles), (live) =>
        homeSelectors(captureSelector(writer, observed), live),
      ),
    );
  /** Recorded files only: a miss refuses, and neither the disk nor the firm seed is read. */
  static readonly recorded = (
    reader: RecordingReader,
    bindings: ReadonlyMap<string, string> = new Map(),
  ) => Layer.succeed(HomeFiles, homeSelectors(replaySelector(reader, bindings)));
}
