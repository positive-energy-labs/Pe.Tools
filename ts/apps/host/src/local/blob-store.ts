import { open } from "node:fs/promises";
import { Readable } from "node:stream";
import { BlobError, BlobStore, type BlobRef, type Sha256 } from "@pe/host-core";
import { CasError, createCasStore } from "@pe/host-internal/cas";
import { Context, Effect, Layer, Option, Stream } from "effect";

type BlobOp = "put" | "get" | "stat" | "stream";

function toBlobError(op: BlobOp, sha256: string | null, error: unknown): BlobError {
  if (error instanceof BlobError) return error;
  if (error instanceof CasError) {
    return new BlobError({
      op,
      sha256: error.sha256 ?? sha256,
      code: error.code === "CAS_HASH_MISMATCH" ? "corrupt" : "unavailable",
      cause: error,
    });
  }
  return new BlobError({ op, sha256, code: "unavailable", cause: error });
}

/** Wrap a local `CasStore` as the portable `BlobStore` port. */
export function makeDesktopBlobStore(rootDir: string) {
  const cas = createCasStore(rootDir);
  const put = Effect.fn("DesktopBlobStore.put")(function* (
    bytes: Uint8Array,
    durable?: boolean,
  ): Effect.fn.Return<BlobRef, BlobError> {
    const result = yield* Effect.tryPromise({
      try: () => cas.putBytesAsync(bytes, { sync: durable === true }),
      catch: (error) => toBlobError("put", null, error),
    });
    return { sha256: result.sha256 as Sha256, sizeBytes: result.sizeBytes };
  });

  const stageCache: BlobStore["Service"]["stageCache"] = (bytes) =>
    Effect.acquireRelease(
      Effect.tryPromise({
        try: () => cas.stageCacheBytes(bytes),
        catch: (error) => toBlobError("put", null, error),
      }),
      (staged) => Effect.promise(staged.discard),
    ).pipe(
      Effect.map((staged) => ({
        blob: { sha256: staged.sha256 as Sha256, sizeBytes: staged.sizeBytes },
        publish: () => {
          try {
            staged.publish();
          } catch (error) {
            throw toBlobError("put", staged.sha256, error);
          }
        },
      })),
    );

  const get = Effect.fn("DesktopBlobStore.get")(function* (
    sha256: Sha256,
  ): Effect.fn.Return<Option.Option<Uint8Array>, BlobError> {
    const buf = yield* Effect.try({
      try: () => cas.getBytes(sha256, { verify: true }),
      catch: (error) => toBlobError("get", sha256, error),
    });
    if (buf === null) return Option.none();
    return Option.some(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  });

  const stat = Effect.fn("DesktopBlobStore.stat")(function* (
    sha256: Sha256,
  ): Effect.fn.Return<Option.Option<BlobRef>, BlobError> {
    const info = yield* Effect.try({
      try: () => cas.stat(sha256),
      catch: (error) => toBlobError("stat", sha256, error),
    });
    if (info === null) return Option.none();
    return Option.some({ sha256: info.sha256 as Sha256, sizeBytes: info.sizeBytes });
  });

  const stream = (sha256: Sha256): Stream.Stream<Uint8Array, BlobError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const target = yield* Effect.try({
          try: () => cas.pathOf(sha256),
          catch: (error) => toBlobError("stream", sha256, error),
        });
        // Open inside acquireRelease so missing blobs fail `unavailable` before the first chunk
        // and the FileHandle is deterministically closed on completion, error, or early interruption.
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
    ...BlobStore.of({ put, stageCache, get, stat, stream }),
    pathOf: cas.pathOf,
    getBytes: cas.getBytes,
  };
}

/** Local file access to the same immutable bytes the portable BlobStore serves. */
export class DesktopBlobStore extends Context.Service<
  DesktopBlobStore,
  ReturnType<typeof makeDesktopBlobStore>
>()("pe/DesktopBlobStore") {}

/** Desktop `BlobStore` Layer backed by `createCasStore(rootDir)`. */
export function desktopBlobStoreLayer(rootDir: string): Layer.Layer<BlobStore | DesktopBlobStore> {
  return Layer.syncContext(() => {
    const store = makeDesktopBlobStore(rootDir);
    return Context.make(BlobStore, store).pipe(Context.add(DesktopBlobStore, store));
  });
}
