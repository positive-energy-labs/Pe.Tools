import { readdirSync, unlinkSync, type Dirent } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { BlobError, BlobStore, CacheBlobStore, type BlobRef, type Sha256 } from "@pe/host-core";
import {
  CasError,
  createCasStore,
  isSha256Hex,
  type CasPutOptions,
  type CasStore,
} from "@pe/host-internal/cas";
import { Context, Effect, Layer, Option, Stream } from "effect";

type BlobOp = "put" | "get" | "stat" | "stream" | "remove";

function toBlobError(op: BlobOp, sha256: string | null, error: unknown): BlobError {
  if (error instanceof BlobError) return error;
  if (error instanceof CasError) {
    return new BlobError({
      op,
      sha256: error.sha256,
      code: error.code === "CAS_HASH_MISMATCH" ? "corrupt" : "unavailable",
      cause: error,
    });
  }
  return new BlobError({ op, sha256, code: "unavailable", cause: error });
}

function blobAccess(cas: CasStore, name: "DesktopBlobStore" | "DesktopCacheBlobStore") {
  const put = (bytes: Uint8Array, options: CasPutOptions) =>
    Effect.tryPromise({
      try: async (): Promise<BlobRef> => {
        const { sha256, sizeBytes } = await cas.putBytesAsync(bytes, options);
        return { sha256: sha256 as Sha256, sizeBytes };
      },
      catch: (error) => toBlobError("put", options.sha256 ?? null, error),
    }).pipe(Effect.withSpan(`${name}.put`));
  const get = (sha256: Sha256) =>
    Effect.try({
      try: () => {
        const buf = cas.getBytes(sha256);
        return buf === null
          ? Option.none<Uint8Array>()
          : Option.some(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      },
      catch: (error) => toBlobError("get", sha256, error),
    }).pipe(Effect.withSpan(`${name}.get`));
  const stat = (sha256: Sha256) =>
    Effect.try({
      try: () => {
        const info = cas.stat(sha256);
        return info === null
          ? Option.none<BlobRef>()
          : Option.some({ sha256, sizeBytes: info.sizeBytes });
      },
      catch: (error) => toBlobError("stat", sha256, error),
    }).pipe(Effect.withSpan(`${name}.stat`));
  return { put, get, stat };
}

export function makeDesktopBlobStore(rootDir: string) {
  const cas = createCasStore(rootDir);
  const { put: publish, get, stat } = blobAccess(cas, "DesktopBlobStore");
  const put = (bytes: Uint8Array, durable = false) => publish(bytes, { sync: durable });

  const stream = (sha256: Sha256): Stream.Stream<Uint8Array, BlobError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const target = yield* Effect.try({
          try: () => cas.pathOf(sha256),
          catch: (error) => toBlobError("stream", sha256, error),
        });
        const handle = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () => open(target, "r"),
            catch: (error) => toBlobError("stream", sha256, error),
          }),
          (fh) => Effect.promise(() => fh.close().catch(() => {})),
        );
        const nodeStream = handle.createReadStream({ autoClose: true });
        yield* Effect.addFinalizer(() => Effect.sync(() => nodeStream.destroy()));
        const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;
        return Stream.fromReadableStream({
          evaluate: () => webStream,
          onError: (error) => toBlobError("stream", sha256, error),
        }).pipe(
          Stream.map((chunk) =>
            chunk instanceof Uint8Array
              ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
              : new Uint8Array(chunk),
          ),
        );
      }),
    );

  return {
    ...BlobStore.of({ put, get, stat, stream }),
    cas,
    pathOf: cas.pathOf,
    getBytes: cas.getBytes,
  };
}

export class DesktopBlobStore extends Context.Service<
  DesktopBlobStore,
  ReturnType<typeof makeDesktopBlobStore>
>()("pe/DesktopBlobStore") {}

export function desktopBlobStoreLayer(rootDir: string): Layer.Layer<BlobStore | DesktopBlobStore> {
  return Layer.syncContext(() => {
    const store = makeDesktopBlobStore(rootDir);
    return Context.make(BlobStore, store).pipe(Context.add(DesktopBlobStore, store));
  });
}

const isMissing = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

export function makeDesktopCacheBlobStore(rootDir: string) {
  const cas = createCasStore(rootDir, "disposable");
  const { put: publish, get, stat } = blobAccess(cas, "DesktopCacheBlobStore");
  const put = (sha256: Sha256, bytes: Uint8Array) => publish(bytes, { sync: false, sha256 });
  const remove = (sha256: Sha256) =>
    Effect.try({
      try: () => {
        try {
          unlinkSync(cas.pathOf(sha256));
        } catch (error) {
          if (!isMissing(error)) throw error;
        }
      },
      catch: (error) => toBlobError("remove", sha256, error),
    });
  const sweep = (keep: (sha256: string) => boolean): number => {
    let removed = 0;
    const root = cas.shardsRoot();
    let shards: Dirent[];
    try {
      shards = readdirSync(root, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) return 0;
      throw error;
    }
    for (const shard of shards) {
      if (!shard.isDirectory()) continue;
      const dir = join(root, shard.name);
      for (const name of readdirSync(dir)) {
        if (!isSha256Hex(name) || keep(name)) continue;
        unlinkSync(join(dir, name));
        removed += 1;
      }
    }
    return removed;
  };
  return { ...CacheBlobStore.of({ put, get, stat, remove }), sweep };
}
