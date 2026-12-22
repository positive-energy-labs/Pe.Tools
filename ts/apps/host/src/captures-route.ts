/**
 * Services sharing a product root read the same durable PNGs at state/captures/blobs/<sha>.png.
 * Each service records its own view and window takings in pe.db, newest first at GET /captures.
 * Pod imports preserve old pictures without claiming a new observation.
 */
import { requireHostMount } from "./command-registry.ts";
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { dirname } from "node:path";
import { Clock, Context, Effect, Layer } from "effect";
import { HttpRouter, type HttpServerRequest, HttpServerResponse as Response } from "effect/http";
import { captureReceiptSchema, captureUrl, type CaptureReceipt } from "@pe/host-contracts/agent";
import { readState, stateValue, stateKind } from "@pe/host-contracts/node/kinds";
import type { StateDirectory } from "@pe/host-contracts/storage-types";
import { z } from "zod";
import { appendKvLog, readKvLog, stateScopeKey } from "./pe-db-kv.ts";
import { sha256Hex, writeArtifact } from "./page-artifacts.ts";

const CAPTURE_RECEIPTS_NS = "capture-receipts";
const pictureKind = stateKind({
  schema: z.unknown(),
  place: (_sha: string) => "Picture capture",
  segments: (sha: string) => ["blobs", `${sha}.png`],
});

export class PictureCaptures {
  private readonly scope: string;
  constructor(
    private readonly storage: StateDirectory,
    private readonly now: () => number,
  ) {
    this.scope = stateScopeKey(storage);
  }

  private write(sha: string, bytes: Buffer) {
    return writeArtifact(this.storage.path, pictureKind.in(this.storage, sha), bytes);
  }

  /** Publish the PNG before recording a new observation, even for a repeated digest. */
  async keep(
    bytes: Buffer,
    facts: Pick<
      CaptureReceipt,
      "origin" | "document" | "view" | "focus" | "registration" | "marks" | "window"
    >,
    signal?: AbortSignal,
  ): Promise<CaptureReceipt> {
    signal?.throwIfAborted();
    const sha = sha256Hex(bytes);
    if (facts.registration && facts.registration.imageSha256 !== sha)
      throw Error(
        `the exported PNG hashes to ${sha}, not the registration's ${facts.registration.imageSha256}; the file changed after Revit registered it`,
      );
    const receipt = captureReceiptSchema.parse({
      ...facts,
      id: randomUUID(),
      sha,
      at: new Date(this.now()).toISOString(),
      byteSize: bytes.length,
      url: captureUrl(sha),
    });
    await this.write(sha, bytes);
    // Cancellation can leave a complete PNG. Only a completed taking earns a receipt.
    signal?.throwIfAborted();
    return appendKvLog(this.storage, CAPTURE_RECEIPTS_NS, this.scope, captureReceiptSchema, () => ({
      value: receipt,
    }));
  }

  /** An imported Pod's picture is a historical observation. */
  async adopt(bytes: Buffer): Promise<string> {
    const sha = sha256Hex(bytes);
    await this.write(sha, bytes);
    return sha;
  }

  /** Every current receipt, newest first. */
  async list(): Promise<CaptureReceipt[]> {
    return readKvLog(this.storage, CAPTURE_RECEIPTS_NS, this.scope, captureReceiptSchema).reverse();
  }

  async blob(sha: string): Promise<Buffer | null> {
    const { path } = pictureKind.in(this.storage, sha);
    // Match the artifact writer even when a link points at bytes with the requested digest.
    for (const entry of [this.storage.path, dirname(path), path])
      if (lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
    return (
      stateValue(
        readState(path, (bytes) => {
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
  static readonly layer = (root: StateDirectory) =>
    Layer.effect(
      PictureCaptureStore,
      Effect.map(
        Clock.Clock,
        (clock) => new PictureCaptures(root, () => clock.currentTimeMillisUnsafe()),
      ),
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
