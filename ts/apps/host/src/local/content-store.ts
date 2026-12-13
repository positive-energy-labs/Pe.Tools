import { storedFiles } from "@pe/host-contracts/node/kinds";
import { HOME_SETTINGS_FILE } from "@pe/host-contracts/agent/route-state";
import type { Home } from "@pe/host-contracts/homes";
import { resolveProjectHome } from "@pe/host-internal/target-homes";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { readdir, readFile, unlink } from "node:fs/promises";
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
  /** Desktop host config supplying `stateTree` when `stateRoot` is not overridden explicitly. */
  readonly config?: Pick<DesktopHostConfigValue, "stateTree">;
  /** Override home discovery (defaults to `contentRootsReady` + `contentHomes`). */
  readonly resolveHomes?: () => Promise<readonly ResolvedDesktopHome[]>;
  /** Override Revit project-pointer resolution (defaults to `resolveProjectHome` against the firm home). */
  readonly locateProject?: (pointer: string) => Promise<ResolvedDesktopHome | null>;
  /** Subscribe to external root change notifications (defaults to `observeContentRoots`). */
  readonly subscribeChanges?: (listener: () => void) => () => void;
  /** Override machine state tree for ADR 0037 rule-7 prior-byte resting. */
  readonly stateRoot?: () => ReturnType<typeof stateTree>;
}

interface HomeRecord {
  readonly ref: HomeRef;
  readonly root: string;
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
  return new ContentError({ op, code: isDenied(error) ? "denied" : "io", cause: error });
}

/** Validate a POSIX relative path (`relPath`). Empty is allowed only for `list`. */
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

/**
 * Scoped desktop `ContentStore` Layer.
 * Mints opaque per-instance `homeId`s so raw OS paths never cross into `@pe/host-core`.
 * Delegates writes to `@pe/host-contracts/node/kinds` `writeHome` (ADR 0037 rule-7 prior-byte
 * blob resting, atomic `wx` first-save, and Windows transient-lock retries).
 */
export function desktopContentStoreLayer(
  options: DesktopContentStoreOptions = {},
): Layer.Layer<ContentStore> {
  return Layer.effect(
    ContentStore,
    Effect.gen(function* () {
      const idToRecord = new Map<string, HomeRecord>();
      const rootKeyToId = new Map<string, string>();
      const changesPubSub = yield* PubSub.sliding<ContentAddress>(256);
      const watchedSettings = new Map<string, FSWatcher>();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const watcher of watchedSettings.values()) watcher.close();
        }),
      );
      // Watch the next component of a user or project Settings path, even before it exists.
      const watchSetting = (at: ContentAddress, path: string) => {
        // Host writes publish firm changes. External edits on the firm share surface as CAS conflicts.
        if (at.tier === "firm" || !HOME_SETTINGS_FILE.test(at.relPath)) return;
        const key = `${at.homeId}/${at.relPath}`;
        if (watchedSettings.has(key)) return;
        let base = dirname(path);
        while (!existsSync(base) && dirname(base) !== base) base = dirname(base);
        const next = relative(base, path).split(sep)[0];
        const release = () => {
          watcher.close();
          watchedSettings.delete(key);
        };
        const watcher = watch(base, { persistent: false }, (event, name) => {
          if (watchedSettings.get(key) !== watcher) return;
          const moved = event === "rename" && name === basename(base);
          if (name !== null && name !== next && !moved) return;
          // The next read rebinds to the newly created or replaced directory.
          if (base !== dirname(path) || moved || !existsSync(base)) release();
          PubSub.publishUnsafe(changesPubSub, at);
        });
        watcher.on("error", () => {
          if (watchedSettings.get(key) !== watcher) return;
          release();
          PubSub.publishUnsafe(changesPubSub, at);
        });
        watchedSettings.set(key, watcher);
      };
      const contextConfig = Option.getOrUndefined(yield* Effect.serviceOption(DesktopHostConfig));
      const readStateRoot =
        options.stateRoot ?? options.config?.stateTree ?? contextConfig?.stateTree;

      const registerHome = (home: ResolvedDesktopHome): HomeRecord => {
        const canonicalRoot = resolve(home.root);
        const key = `${home.tier}\0${canonicalRoot}`;
        let id = rootKeyToId.get(key);
        if (!id) {
          id = `home_${sha256Hex(key).slice(0, 16)}`;
          rootKeyToId.set(key, id);
        }
        const record: HomeRecord = {
          root: canonicalRoot,
          ref: {
            tier: home.tier,
            homeId: id,
            label: defaultLabel(home),
            writable: home.writable ?? true,
          },
        };
        idToRecord.set(id, record);
        return record;
      };

      const fetchHomes =
        options.resolveHomes ??
        (async (): Promise<readonly ResolvedDesktopHome[]> => {
          await contentRootsReady();
          return contentHomes().map((home: Home) => ({
            tier: home.tier,
            root: home.root,
            writable: true,
          }));
        });

      const resolveLocatedProject =
        options.locateProject ??
        (async (pointer: string): Promise<ResolvedDesktopHome | null> => {
          await contentRootsReady();
          const firm = contentHomes().find((h) => h.tier === "firm")?.root ?? null;
          const root = await resolveProjectHome(pointer, firm);
          return root ? { tier: "project", root, writable: true } : null;
        });

      const subscribe = options.subscribeChanges ?? observeContentRoots;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          subscribe(() => {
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
        try: async () => (await fetchHomes()).map((h) => registerHome(h).ref),
        catch: (error) => toContentError("homes", error),
      });

      const locate = Effect.fn("DesktopContentStore.locate")(function* (
        pointer: string,
      ): Effect.fn.Return<Option.Option<HomeRef>, ContentError> {
        const found = yield* Effect.tryPromise({
          try: () => resolveLocatedProject(pointer),
          catch: (error) => toContentError("locate", error),
        });
        if (!found) return Option.none();
        return Option.some(registerHome(found).ref);
      });

      const read = Effect.fn("DesktopContentStore.read")(function* (
        at: ContentAddress,
      ): Effect.fn.Return<Option.Option<BlobRef & { readonly bytes: Uint8Array }>, ContentError> {
        const segments = yield* validateRelPath("read", at.relPath, false);
        const home = yield* resolveHome("read", at);
        const target = yield* resolveTargetPath("read", home, segments);
        const bytes = yield* Effect.tryPromise({
          try: () => {
            watchSetting(at, target);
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
              // HomesService rests prior bytes into BlobStore before calling ContentStore.write (P-022a).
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

        yield* PubSub.publish(changesPubSub, at);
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
                await unlink(target);
              } catch (error) {
                if (!isMissing(error)) throw error;
              }
            }
          },
          catch: (error) => toContentError("remove", error),
        });

        yield* PubSub.publish(changesPubSub, at);
      });

      return ContentStore.of({
        homes,
        locate,
        read,
        list,
        write,
        remove,
        changes: Stream.fromPubSub(changesPubSub),
      });
    }),
  );
}
