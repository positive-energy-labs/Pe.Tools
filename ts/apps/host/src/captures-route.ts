/**
 * CAPTURES — the one picture currency (pages ledger, 2026-10-04). Every successful
 * `revit.context.view-image` answer through `/call`, whoever asked (web, pea CLI, the
 * `capture_view` tool), and each successful Revit window taking are kept here. The PNG is stored
 * once per sha under `blobs/`, and one receipt per
 * taking appended to `pe.db` `kv` (`capture-receipts`). `GET /captures` lists the receipts newest first and
 * `GET /captures/<sha>.png` serves a blob from this store only.
 *
 * The store is product-wide (`<product>/state/captures`), not per host service, so a dev host and
 * the installed host draw the same `<img src="/captures/<sha>.png">`.
 */
import { requireHostMount } from "./command-registry.ts";
import { randomUUID } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Clock, Context, Effect, Layer, Option, Schema } from "effect";
import { HttpRouter, type HttpServerRequest, HttpServerResponse as Response } from "effect/http";
import { captureReceiptSchema, captureUrl, type CaptureReceipt } from "@pe/host-contracts/agent";
import { readState, stateValue, stateKind } from "@pe/host-contracts/node/kinds";
import type { StateDirectory } from "@pe/host-contracts/storage-types";
import { z } from "zod";
import { appendKvLog, kvLogBytes, readKvLog, stateScopeKey } from "./pe-db-kv.ts";

const CAPTURE_RECEIPTS_NS = "capture-receipts";
const pictureKind = stateKind({
  schema: z.unknown(),
  place: (_sha: string) => "Picture capture",
  segments: (sha: string) => ["blobs", `${sha}.png`],
});
import { DesktopHostConfig, resolveDesktopHostConfig } from "./desktop-config.ts";
import { sha256Hex, writeArtifact } from "./page-artifacts.ts";

const isMissing = (error: unknown) => (error as { code?: string } | null)?.code === "ENOENT";

/** A taking that would carry the store past its byte bound is refused; nothing is evicted. */
export class PictureStoreFull extends Schema.TaggedError<PictureStoreFull>()("PictureStoreFull", {
  message: Schema.String,
  maxBytes: Schema.Number,
}) {}

/** Chosen default (no bound existed): 1 GiB over blobs plus the receipts file (ADR 0029 rule 15). */
const PICTURE_STORE_MAX_BYTES = 1024 ** 3;

export class PictureCaptures {
  private readonly blobs: string;
  private readonly scope: string;
  private readonly legacyReceipts: string;
  /** Bytes on disk plus every reservation. Two concurrent takings of one new sha both count it: refused early, never written past the bound. */
  private used: Promise<number> | undefined;
  constructor(
    private readonly storage: StateDirectory,
    private readonly maxBytes: number,
    private readonly now: () => number,
  ) {
    this.blobs = dirname(pictureKind.in(storage, "0".repeat(64)).path);
    this.scope = stateScopeKey(storage);
    this.legacyReceipts = join(storage.path, "receipts.jsonl");
  }

  /** Reserve `bytes` against the bound before anything is written, or refuse. */
  private async reserve(bytes: number) {
    this.used ??= readdir(this.blobs)
      .then(
        (names) =>
          Promise.all(names.map((name) => stat(join(this.blobs, name)).then((s) => s.size))),
        (error: unknown) => (isMissing(error) ? [] : Promise.reject(error)),
      )
      .then((blobs) =>
        blobs.reduce(
          (sum, size) => sum + size,
          kvLogBytes(this.storage, CAPTURE_RECEIPTS_NS, this.scope, captureReceiptSchema, {
            legacyPath: this.legacyReceipts,
          }),
        ),
      );
    const used = await this.used;
    if (used + bytes > this.maxBytes)
      throw new PictureStoreFull({
        message: `Picture store is full (${used} of ${this.maxBytes} bytes); this taking was not kept`,
        maxBytes: this.maxBytes,
      });
    this.used = Promise.resolve(used + bytes);
  }

  private isNew(sha: string) {
    return stat(this.blobPath(sha)).then(
      () => false,
      (error: unknown) => (isMissing(error) ? true : Promise.reject(error)),
    );
  }

  // Content-addressed and never renamed over: Windows refuses that while a reader holds the blob.
  private write(sha: string, bytes: Buffer) {
    return writeArtifact(this.blobs, pictureKind.in(this.storage, sha), bytes);
  }

  blobPath(sha: string): string {
    return pictureKind.in(this.storage, sha).path;
  }

  /** Keep one taking: the blob if this sha is new, then one appended receipt. */
  async keep(
    bytes: Buffer,
    facts: Pick<
      CaptureReceipt,
      "origin" | "document" | "view" | "focus" | "registration" | "marks" | "window"
    >,
  ): Promise<CaptureReceipt> {
    const sha = sha256Hex(bytes);
    if (facts.registration && facts.registration.imageSha256 !== sha)
      throw Error(
        `the exported PNG hashes to ${sha}, not the registration's ${facts.registration.imageSha256}; the file changed after Revit registered it`,
      );
    const receipt = captureReceiptSchema.parse({
      id: randomUUID(),
      sha,
      at: new Date(this.now()).toISOString(),
      byteSize: bytes.length,
      url: captureUrl(sha),
      ...facts,
    });
    const lineBytes = Buffer.byteLength(JSON.stringify(receipt)) + 1;
    // Every taking keeps its own receipt; only the blob is shared by sha.
    await this.reserve(((await this.isNew(sha)) ? bytes.length : 0) + lineBytes);
    await this.write(sha, bytes);
    appendKvLog(
      this.storage,
      CAPTURE_RECEIPTS_NS,
      this.scope,
      captureReceiptSchema,
      () => ({
        value: receipt,
      }),
      { legacyPath: this.legacyReceipts },
    );
    return receipt;
  }

  /**
   * Hold one blob by its hash with no receipt: an imported pod's capture is an old observation, not
   * a taking on this host. Returns the sha.
   */
  async adopt(bytes: Buffer): Promise<string> {
    const sha = sha256Hex(bytes);
    if (await this.isNew(sha)) await this.reserve(bytes.length);
    await this.write(sha, bytes);
    return sha;
  }

  /** Every current receipt, newest first. */
  async list(): Promise<CaptureReceipt[]> {
    return readKvLog(this.storage, CAPTURE_RECEIPTS_NS, this.scope, captureReceiptSchema, {
      legacyPath: this.legacyReceipts,
    }).reverse();
  }

  async blob(sha: string): Promise<Buffer | null> {
    return (
      stateValue(
        readState(pictureKind.in(this.storage, sha).path, (bytes) => {
          if (sha256Hex(bytes) !== sha) throw Error("Capture hash does not match its address");
          return bytes;
        }),
      ) ?? null
    );
  }
}

/** The host's one picture store; time is the layer's `Clock`. It holds no open resource between calls. */
export class PictureCaptureStore extends Context.Service<PictureCaptureStore, PictureCaptures>()(
  "pe/PictureCaptures",
) {
  static readonly layer = (root?: StateDirectory, maxBytes = PICTURE_STORE_MAX_BYTES) =>
    Layer.effect(
      PictureCaptureStore,
      Effect.gen(function* () {
        const clock = yield* Effect.service(Clock.Clock);
        const dir =
          root ??
          Option.match(yield* Effect.serviceOption(DesktopHostConfig), {
            onSome: (config) => config.stateTree().directory("captures"),
            onNone: () => resolveDesktopHostConfig().stateTree().directory("captures"),
          });
        return new PictureCaptures(dir, maxBytes, () => clock.currentTimeMillisUnsafe());
      }),
    );
}

const blobPattern = /^\/captures\/([0-9a-f]{64})\.png$/;
const failed = (error: unknown) =>
  Response.jsonUnsafe(
    { status: 500, title: error instanceof Error ? error.message : String(error) },
    { status: 500, headers: { "content-type": "application/problem+json" } },
  );

const serveCapture = (req: HttpServerRequest.HttpServerRequest) =>
  Effect.flatMap(Effect.service(PictureCaptureStore), (captures) => {
    const path = new URL(req.url, "http://host").pathname;
    if (path === "/captures" || path === "/captures/")
      return Effect.tryPromise(() => captures.list()).pipe(
        Effect.map((list) => Response.jsonUnsafe({ captures: list })),
        Effect.catch((error) => Effect.succeed(failed(error))),
      );
    // The caller names only a sha, never a path.
    const sha = blobPattern.exec(path)?.[1];
    if (!sha) return Effect.succeed(Response.empty({ status: 400 }));
    return Effect.tryPromise(() => captures.blob(sha)).pipe(
      Effect.map((bytes) =>
        bytes
          ? Response.uint8Array(bytes, {
              contentType: "image/png",
              // Content-addressed: the bytes under a sha never change.
              headers: { "cache-control": "public, max-age=31536000, immutable" },
            })
          : Response.empty({ status: 404 }),
      ),
      Effect.catch((error) => Effect.succeed(failed(error))),
    );
  });

/** `/captures/*` also claims the bare path. Resolve the mount at boot, after the registry loads. */
export const capturesRoute = Layer.unwrap(
  Effect.sync(() =>
    HttpRouter.add(...requireHostMount("GET", "/captures/*", "File").address, serveCapture),
  ),
);
