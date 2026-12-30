import { JournaledHomeWrite } from "@pe/host-core/homes";
import { storedFiles } from "@pe/host-contracts/node/kinds";
import { HOME_SETTINGS_FILE } from "@pe/host-contracts/agent/route-state";
import { desktopHomeId, desktopProject } from "@pe/host-internal/home-files";
import { acceptProjectHomeAsync } from "@pe/host-internal/target-homes";
import { existsSync, unlinkSync, watch, type FSWatcher } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isStateTemporary } from "../run-files.ts";

import type { stateTree } from "@pe/host-contracts/node/service-identity";
import {
  ContentError,
  ContentStore,
  sha256Hex,
  type BlobRef,
  type ContentAddress,
  type ContentEntry,
  type ContentFolder,
  type ContentStores,
  type Expect,
  type HomeRef,
  type HomeTier,
  type Sha256,
} from "@pe/host-core";
import { Effect, Layer, Option, PubSub, Stream } from "effect";
import { contentHomes, contentRootsReady, observeContentRoots } from "../content-roots.ts";
import { DesktopHostConfig, type DesktopHostConfigValue } from "../desktop-config.ts";
import { homeFileKind } from "../home-file-kind.ts";

type ContentOp = "homes" | "locate" | "read" | "list" | "write" | "remove";

interface ResolvedDesktopHome {
  readonly tier: HomeTier;
  readonly root: string;
  readonly label?: string;
  readonly writable?: boolean;
}

export interface DesktopContentStoreOptions {
  readonly config?: Pick<DesktopHostConfigValue, "stateTree">;
  readonly resolveHomes?: () => Promise<readonly ResolvedDesktopHome[]>;
  readonly subscribeChanges?: (listener: (moved: boolean) => void) => () => void;
  readonly stateRoot?: () => ReturnType<typeof stateTree>;
}

interface HomeRecord {
  readonly publicId: string | null;
  readonly ref: HomeRef;
  readonly root: string;
  readonly shownAt?: ContentAddress;
}

const errnoOf = (error: unknown): string =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code
    : "";

const isMissing = (error: unknown): boolean => {
  const code = errnoOf(error);
  return code === "ENOENT" || code === "ENOTDIR";
};

const isDenied = (error: unknown): boolean => {
  const code = errnoOf(error);
  return code === "EACCES" || code === "EPERM" || code === "EROFS";
};

function toContentError(op: ContentOp, error: unknown): ContentError {
  if (error instanceof ContentError) return error;
  if (op === "write" || op === "remove")
    console.warn(`Could not ${op} a home file: ${String(error)}`);
  return new ContentError({ op, code: isDenied(error) ? "denied" : "io", cause: error });
}

function validateRelPath(
  op: ContentOp,
  relPath: string,
  allowEmpty: boolean,
): Effect.Effect<readonly string[], ContentError> {
  if (relPath === "") {
    return allowEmpty
      ? Effect.succeed([])
      : Effect.fail(new ContentError({ op, code: "invalid-path" }));
  }
  if (
    relPath.includes("\\") ||
    relPath.includes("\0") ||
    relPath.startsWith("/") ||
    relPath.endsWith("/") ||
    /^[A-Za-z]:/.test(relPath) ||
    relPath !== relPath.normalize("NFC")
  ) {
    return Effect.fail(new ContentError({ op, code: "invalid-path" }));
  }
  const segments = relPath.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      return Effect.fail(new ContentError({ op, code: "invalid-path" }));
    }
  }
  return Effect.succeed(segments);
}

function defaultLabel(home: ResolvedDesktopHome): string {
  if (home.label) return home.label;
  if (home.tier === "user") return "User";
  if (home.tier === "firm") return "Firm";
  return basename(dirname(home.root)) || "Project";
}

async function readBytesOrNull(path: string): Promise<Uint8Array | null> {
  try {
    const buf = await readFile(path);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

export const nameMatch = (name: string) => {
  const dot = Math.max(name.lastIndexOf("."), 0);
  const parts = [name.slice(0, dot), name.slice(dot)];
  const numbered = parts.map((part) => `${RegExp.escape(part)}(?: \\(\\d{1,2}\\)| \\d{1,2})*`);
  return new RegExp(`^${numbered.join("")}$`, sep === "\\" ? "i" : "");
};

export async function storeFolders(root: string, segments: readonly string[]) {
  let target = dirname(root);
  let folders = [target];
  for (const name of [basename(root), ...segments]) {
    const match = nameMatch(name);
    const found = await Promise.all(
      folders.map(async (folder) =>
        (await readdir(folder, { withFileTypes: true }))
          .filter((entry) => entry.isDirectory() && match.test(entry.name))
          .map((entry) => (relative(entry.name, name) ? entry.name : name))
          .sort((a, b) => Number(b === name) - Number(a === name) || (a < b ? -1 : 1))
          .map((entry) => join(folder, entry)),
      ),
    );
    target = found[folders.indexOf(target)]?.[0] ?? join(target, name);
    folders = found.flat();
  }
  return { target, folders };
}

export const reaches = (path: string, event: string, name: string | null) => {
  if (name === null) return true;
  const [parts, seen] = [path.split(sep), name.split(sep)];
  if (seen.length > parts.length || (seen.length < parts.length && event !== "rename"))
    return false;
  return seen.every((entry, depth) =>
    parts[depth] === "*" ? !entry.endsWith(".tmp") : nameMatch(parts[depth]!).test(entry),
  );
};

const inside = (base: string, path: string) => {
  const rel = relative(base, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

const physical = (path: string) =>
  realpath(path).catch((error) => {
    if (isMissing(error) || errnoOf(error) === "ELOOP") return null;
    throw error;
  });

async function childFolders(root: string, directory: string, signal: AbortSignal) {
  const result: ContentFolder<ContentError>[] = [];
  const home = await physical(root);
  const base = await physical(directory);
  if (!home || !base || !inside(home, base)) return result;
  const entries = await readdir(base, { withFileTypes: true }).catch((error) => {
    if (isMissing(error)) return [];
    throw error;
  });
  for (const entry of entries) {
    signal.throwIfAborted();
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    let dir;
    try {
      dir = await physical(join(base, entry.name));
      if (
        !dir ||
        !inside(home, dir) ||
        dir === base ||
        inside(dir, base) ||
        !(await stat(dir)).isDirectory()
      )
        continue;
    } catch (error) {
      const unavailable = () => Effect.fail(toContentError("read", error));
      result.push({ name: entry.name, read: unavailable, has: unavailable });
      continue;
    }
    const member = (path: string, boundary: string) =>
      validateRelPath("read", path, false).pipe(
        Effect.flatMap((parts) =>
          Effect.tryPromise({
            try: async () => {
              const real = await physical(join(dir, ...parts));
              return real && inside(boundary, real) && (await stat(real)).isFile() ? real : null;
            },
            catch: (error) => toContentError("read", error),
          }),
        ),
      );
    result.push({
      name: entry.name,
      has: (path) => member(path, dir).pipe(Effect.map(Boolean)),
      read: (path) =>
        member(path, home).pipe(
          Effect.flatMap((file) =>
            file === null
              ? Effect.succeed(null)
              : Effect.tryPromise({
                  try: (signal) => readFile(file, { signal }),
                  catch: (error) => toContentError("read", error),
                }),
          ),
        ),
    });
  }
  return result;
}

export function desktopContentStoreLayer(
  options: DesktopContentStoreOptions = {},
): Layer.Layer<ContentStore> {
  return Layer.effect(
    ContentStore,
    Effect.gen(function* () {
      const idToRecord = new Map<string, HomeRecord>();
      const changesPubSub = yield* PubSub.sliding<ContentAddress>(256);
      const watches = new Map<
        string,
        { watcher: FSWatcher; lost: () => void; paths: Map<string, ContentAddress> }
      >();
      const published = new Map<string, Sha256 | null>();
      const remember = (path: string, sha: Sha256 | null) => {
        if ([...watches.values()].some(({ paths }) => paths.has(path))) published.set(path, sha);
      };
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const { watcher } of watches.values()) watcher.close();
          watches.clear();
        }),
      );
      const watchHome = (at: ContentAddress, home: HomeRecord, path: string) => {
        const root = at.tier === "project" ? dirname(home.root) : home.root;
        const held = watches.get(root);
        if (held) return void held.paths.set(path, at);
        const paths = new Map([[path, at]]);
        let watcher: FSWatcher;
        try {
          watcher = watch(root, { persistent: false, recursive: true });
        } catch {
          return;
        }
        const invalidate = (at: ContentAddress, path: string) => {
          published.delete(path);
          PubSub.publishUnsafe(changesPubSub, at);
        };
        const lost = () => {
          if (watches.get(root)?.watcher !== watcher) return;
          watches.delete(root);
          watcher.close();
          paths.forEach(invalidate);
        };
        watcher.on("error", lost).on("change", (event, name) => {
          if (name === "") return lost();
          for (const [path, at] of paths) {
            if (!reaches(relative(root, path), event, name && String(name))) continue;
            const own = published.get(path);
            if (own === undefined) invalidate(at, path);
            else
              void readBytesOrNull(path).then(
                (bytes) => {
                  const now = bytes === null ? null : sha256Hex(bytes);
                  if (published.get(path) === own && now !== own) invalidate(at, path);
                },
                () => invalidate(at, path),
              );
          }
        });
        watches.set(root, { watcher, lost, paths });
      };
      const contextConfig = Option.getOrUndefined(yield* Effect.serviceOption(DesktopHostConfig));
      const readStateRoot =
        options.stateRoot ?? options.config?.stateTree ?? contextConfig?.stateTree;

      const registerHome = (record: HomeRecord): HomeRef => {
        idToRecord.set(record.ref.homeId, record);
        return record.ref;
      };

      const fetchHomes =
        options.resolveHomes ??
        (async (): Promise<readonly ResolvedDesktopHome[]> => {
          await contentRootsReady();
          return contentHomes();
        });

      const subscribe = options.subscribeChanges ?? observeContentRoots;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          subscribe((moved) => {
            if (!moved) return;
            for (const record of idToRecord.values()) {
              PubSub.publishUnsafe(changesPubSub, {
                tier: record.ref.tier,
                homeId: record.ref.homeId,
                relPath: "",
              });
            }
          }),
        ),
        (unsubscribe) => Effect.sync(() => unsubscribe()),
      );

      const resolveHome = (
        op: ContentOp,
        at: Pick<ContentAddress, "tier" | "homeId">,
      ): Effect.Effect<HomeRecord, ContentError> => {
        const record = idToRecord.get(at.homeId);
        if (!record || record.ref.tier !== at.tier) {
          return Effect.fail(new ContentError({ op, code: "home-unavailable" }));
        }
        return Effect.succeed(record);
      };

      const resolveTargetPath = (
        op: ContentOp,
        record: HomeRecord,
        segments: readonly string[],
      ): Effect.Effect<string, ContentError> => {
        const target = segments.length ? resolve(record.root, ...segments) : record.root;
        const away = relative(record.root, target);
        if (away.startsWith("..") || isAbsolute(away)) {
          return Effect.fail(new ContentError({ op, code: "invalid-path" }));
        }
        return Effect.succeed(target);
      };

      const homes = Effect.tryPromise({
        try: async () =>
          (await fetchHomes()).map((home) =>
            registerHome({
              root: resolve(home.root),
              publicId: null,
              ref: {
                tier: home.tier,
                homeId: desktopHomeId(home.tier, home.root),
                label: defaultLabel(home),
                writable: home.writable ?? true,
              },
            }),
          ),
        catch: (error) => toContentError("homes", error),
      });

      const locate = Effect.fn("DesktopContentStore.locate")(function* (
        pointer: string,
      ): Effect.fn.Return<Option.Option<HomeRef>, ContentError> {
        const found = yield* Effect.tryPromise({
          try: async () => {
            await contentRootsReady();
            const firm = contentHomes().find((h) => h.tier === "firm")?.root ?? null;
            return acceptProjectHomeAsync(pointer, firm);
          },
          catch: (error) => toContentError("locate", error),
        });
        if (found.kind === "refused") {
          for (const [root, { lost }] of watches) if (!existsSync(root)) lost();
          return Option.none();
        }
        const { root, publicId, storageId, label } = desktopProject(found);
        return Option.some(
          registerHome({
            root,
            publicId,
            ref: { tier: "project", homeId: storageId, label, writable: true },
          }),
        );
      });

      const read = Effect.fn("DesktopContentStore.read")(function* (
        at: ContentAddress,
      ): Effect.fn.Return<Option.Option<BlobRef & { readonly bytes: Uint8Array }>, ContentError> {
        const segments = yield* validateRelPath("read", at.relPath, false);
        const home = yield* resolveHome("read", at);
        const target = yield* resolveTargetPath("read", home, segments);
        const bytes = yield* Effect.tryPromise({
          try: () => {
            if (at.tier !== "firm" && HOME_SETTINGS_FILE.test(at.relPath))
              watchHome(at, home, target);
            return readBytesOrNull(target);
          },
          catch: (error) => toContentError("read", error),
        });
        if (bytes === null) return Option.none();
        return Option.some({
          sha256: sha256Hex(bytes),
          sizeBytes: bytes.byteLength,
          bytes,
        });
      });

      const list = Effect.fn("DesktopContentStore.list")(function* (
        under: ContentAddress,
      ): Effect.fn.Return<ReadonlyArray<ContentEntry>, ContentError> {
        const segments = yield* validateRelPath("list", under.relPath, true);
        const home = yield* resolveHome("list", under);
        const startDir = yield* resolveTargetPath("list", home, segments);

        return yield* Effect.tryPromise({
          try: async () => {
            const entries: ContentEntry[] = [];
            const walk = async (dir: string, prefix: readonly string[]) => {
              let dirEntries;
              try {
                dirEntries = await readdir(dir, { withFileTypes: true });
              } catch (error) {
                if (isMissing(error)) return;
                throw error;
              }
              dirEntries.sort((a, b) => a.name.localeCompare(b.name));
              for (const entry of dirEntries) {
                if (entry.isSymbolicLink()) continue;
                const nextSegments = [...prefix, entry.name];
                const full = join(dir, entry.name);
                if (entry.isDirectory()) {
                  await walk(full, nextSegments);
                } else if (entry.isFile() && !isStateTemporary(entry.name)) {
                  const bytes = await readBytesOrNull(full);
                  if (bytes === null) continue;
                  entries.push({
                    address: {
                      tier: home.ref.tier,
                      homeId: home.ref.homeId,
                      relPath: nextSegments.join("/"),
                    },
                    sha256: sha256Hex(bytes),
                    sizeBytes: bytes.byteLength,
                  });
                }
              }
            };
            await walk(startDir, segments);
            return entries;
          },
          catch: (error) => toContentError("list", error),
        });
      });

      const stores = Effect.fn("DesktopContentStore.stores")(function* (
        under: ContentAddress,
      ): Effect.fn.Return<ContentStores, ContentError> {
        const segments = yield* validateRelPath("list", under.relPath, false);
        const home = yield* resolveHome("list", under);
        const own = yield* resolveTargetPath("list", home, segments);
        return yield* Effect.tryPromise({
          try: async () => {
            const { target, folders } = await storeFolders(home.root, segments);
            const at = (folder: string): ContentAddress => {
              if (folder === own) return under;
              const { tier, label } = home.ref;
              const homeId = desktopHomeId("store", folder);
              const ref = { tier, homeId, label, writable: folder === target };
              registerHome({ root: dirname(folder), publicId: null, shownAt: under, ref });
              return { tier, homeId, relPath: basename(folder) };
            };
            watchHome(under, home, join(own, "*"));
            const list = async (folder: string) => {
              const entries = await readdir(folder, { withFileTypes: true });
              const names = entries.flatMap((entry) => (entry.isFile() ? [entry.name] : []));
              return { at: at(folder), names };
            };
            return { target: at(target), folders: await Promise.all(folders.map(list)) };
          },
          catch: (error) =>
            isMissing(error)
              ? new ContentError({ op: "list", code: "home-unavailable", cause: error })
              : toContentError("list", error),
        });
      });

      const write = Effect.fn("DesktopContentStore.write")(function* (
        at: ContentAddress,
        bytes: Uint8Array,
        expect: Expect,
      ): Effect.fn.Return<BlobRef & { readonly priorSha256: Sha256 | null }, ContentError> {
        const segments = yield* validateRelPath("write", at.relPath, false);
        const home = yield* resolveHome("write", at);
        if (!home.ref.writable) {
          return yield* new ContentError({ op: "write", code: "denied" });
        }
        if (!readStateRoot) {
          return yield* new ContentError({ op: "write", code: "home-unavailable" });
        }
        const target = yield* resolveTargetPath("write", home, segments);
        const snapshot = new Uint8Array(bytes);

        const result = yield* Effect.tryPromise({
          try: async () => {
            const file = homeFileKind.in(
              readStateRoot().home({ root: home.root, tier: home.ref.tier }),
              segments,
            );
            if (expect !== "any") {
              const outcome = storedFiles.writeHome(file, snapshot, expect.priorSha256, {
                restPrior: false,
              });
              if (!outcome.ok) {
                throw new ContentError({
                  op: "write",
                  code: "conflict",
                  actualSha256: outcome.actualSha256,
                });
              }
              return {
                sha256: outcome.sha256 as Sha256,
                sizeBytes: snapshot.byteLength,
                priorSha256: outcome.priorSha256 as Sha256 | null,
              };
            }

            const initial = await readBytesOrNull(target);
            let expected: string | null = initial === null ? null : sha256Hex(initial);
            for (let attempt = 0; attempt < 4; attempt++) {
              const outcome = storedFiles.writeHome(file, snapshot, expected, { restPrior: false });
              if (outcome.ok) {
                return {
                  sha256: outcome.sha256 as Sha256,
                  sizeBytes: snapshot.byteLength,
                  priorSha256: outcome.priorSha256 as Sha256 | null,
                };
              }
              expected = outcome.actualSha256;
            }
            throw new ContentError({ op: "write", code: "conflict", actualSha256: expected });
          },
          catch: (error) => toContentError("write", error),
        });

        remember(target, result.sha256);
        if (!(yield* JournaledHomeWrite)) yield* PubSub.publish(changesPubSub, home.shownAt ?? at);
        return result;
      });

      const remove = Effect.fn("DesktopContentStore.remove")(function* (
        at: ContentAddress,
        expect: Expect,
      ): Effect.fn.Return<void, ContentError> {
        const segments = yield* validateRelPath("remove", at.relPath, false);
        const home = yield* resolveHome("remove", at);
        if (!home.ref.writable) {
          return yield* new ContentError({ op: "remove", code: "denied" });
        }
        const target = yield* resolveTargetPath("remove", home, segments);

        yield* Effect.tryPromise({
          try: async () => {
            const currentBytes = await readBytesOrNull(target);
            const actualSha256: Sha256 | null =
              currentBytes === null ? null : sha256Hex(currentBytes);
            if (expect !== "any" && expect.priorSha256 !== actualSha256) {
              throw new ContentError({
                op: "remove",
                code: "conflict",
                actualSha256,
              });
            }
            if (currentBytes !== null) {
              try {
                unlinkSync(target);
              } catch (error) {
                if (!isMissing(error)) throw error;
              }
            }
          },
          catch: (error) => toContentError("remove", error),
        });

        remember(target, null);
        if (!(yield* JournaledHomeWrite)) yield* PubSub.publish(changesPubSub, at);
      });

      return ContentStore.of({
        homes,
        locate,
        projectPublicId: (id) => idToRecord.get(id)?.publicId ?? null,
        read,
        folders: (under) =>
          Effect.gen(function* () {
            const segments = yield* validateRelPath("list", under.relPath, false);
            const home = yield* resolveHome("list", under);
            const path = yield* resolveTargetPath("list", home, segments);
            return yield* Effect.tryPromise({
              try: (signal) => childFolders(home.root, path, signal),
              catch: (error) => toContentError("list", error),
            });
          }),
        list,
        stores,
        write,
        remove,
        changes: Stream.fromPubSub(changesPubSub),
      });
    }),
  );
}
