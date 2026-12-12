import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, rename, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Home } from "@pe/host-contracts/homes";
import { resolveProjectHome } from "@pe/host-contracts/node/product-paths";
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

type ContentOp = "homes" | "locate" | "read" | "list" | "write" | "remove";

interface ResolvedDesktopHome {
  readonly tier: HomeTier;
  readonly root: string;
  readonly label?: string;
  readonly writable?: boolean;
}

export interface DesktopContentStoreOptions {
  /** Override home discovery (defaults to `contentRootsReady` + `contentHomes`). */
  readonly resolveHomes?: () => Promise<readonly ResolvedDesktopHome[]>;
  /** Override Revit project-pointer resolution (defaults to `resolveProjectHome` against the firm home). */
  readonly locateProject?: (pointer: string) => Promise<ResolvedDesktopHome | null>;
  /** Subscribe to external root change notifications (defaults to `observeContentRoots`). */
  readonly subscribeChanges?: (listener: () => void) => () => void;
}

interface HomeRecord {
  readonly ref: HomeRef;
  readonly root: string;
}

const TEMP_FILE_PATTERN = /^\..+\.[0-9a-f-]{36}\.tmp$/i;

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
 * Every `write` stages a temp file, datasyncs, and atomically renames on both first-save and overwrite.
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
          try: () => readBytesOrNull(target),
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
                } else if (entry.isFile() && !TEMP_FILE_PATTERN.test(entry.name)) {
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
        const target = yield* resolveTargetPath("write", home, segments);
        const snapshot = new Uint8Array(bytes);
        const nextSha256 = sha256Hex(snapshot);

        const result = yield* Effect.tryPromise({
          try: async () => {
            const priorBytes = await readBytesOrNull(target);
            const priorSha256: Sha256 | null = priorBytes === null ? null : sha256Hex(priorBytes);
            if (expect !== "any" && expect.priorSha256 !== priorSha256) {
              throw new ContentError({
                op: "write",
                code: "conflict",
                actualSha256: priorSha256,
              });
            }

            const parent = dirname(target);
            await mkdir(parent, { recursive: true });
            const tempPath = join(parent, `.${basename(target)}.${randomUUID()}.tmp`);
            let renamed = false;
            try {
              const handle = await open(tempPath, "wx", 0o644);
              try {
                await handle.writeFile(snapshot);
                await handle.datasync();
              } finally {
                await handle.close();
              }

              // Re-check before atomic rename on first-save so a concurrent creator fails with conflict.
              if (expect !== "any" && expect.priorSha256 === null) {
                const raced = await lstat(target).then(
                  () => true,
                  (err) => (isMissing(err) ? false : Promise.reject(err)),
                );
                if (raced) {
                  const actualBytes = await readBytesOrNull(target);
                  throw new ContentError({
                    op: "write",
                    code: "conflict",
                    actualSha256: actualBytes === null ? null : sha256Hex(actualBytes),
                  });
                }
              }

              await rename(tempPath, target);
              renamed = true;
            } finally {
              if (!renamed) {
                await unlink(tempPath).catch(() => {});
              }
            }

            return {
              sha256: nextSha256,
              sizeBytes: snapshot.byteLength,
              priorSha256,
            };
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

      const changes = Stream.fromPubSub(changesPubSub);

      return ContentStore.of({ homes, locate, read, list, write, remove, changes });
    }),
  );
}
