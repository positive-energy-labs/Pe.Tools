import {
  SpaceStagingError,
  SpaceStagingInbox,
  type Sha256,
  type SpaceStagedFile,
  type SpaceStagingReceipt,
  type StagedSpaceCapture,
} from "@pe/host-core";
import { Effect, Layer } from "effect";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";

const TOKEN = /^[0-9a-f]{32}$/;
const ABANDONED_MS = 60 * 60 * 1000;

const invalid = (message: string) => new SpaceStagingError({ code: "invalid", message });

const readVerified = async (path: string, expected: SpaceStagedFile, label: string) => {
  const bytes = await readFile(path).catch(() => {
    throw invalid(`Staged ${label} is missing`);
  });
  if (bytes.byteLength !== expected.byteLength)
    throw invalid(
      `Staged ${label} is ${bytes.byteLength} bytes, receipt says ${expected.byteLength}`,
    );
  if (createHash("sha256").update(bytes).digest("hex") !== expected.sha256)
    throw invalid(`Staged ${label} does not match its receipt digest`);
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
};

const readChunk = async (folder: string, c: SpaceStagedFile) => {
  const bytes = await readVerified(
    join(folder, "chunks", `${c.sha256}.pesg`),
    c,
    `chunk ${c.sha256}`,
  );
  return [c.sha256 as Sha256, bytes] as const;
};

const take = async (root: string, receipt: SpaceStagingReceipt): Promise<StagedSpaceCapture> => {
  if (!TOKEN.test(receipt.token)) throw invalid("Staging token is not 32 lowercase hex characters");
  const folder = join(root, receipt.token);
  try {
    const expected = new Set(receipt.chunks.map((c) => `${c.sha256}.pesg`));
    if (expected.size !== receipt.chunks.length) throw invalid("Receipt names a chunk twice");
    const present = await readdir(join(folder, "chunks")).catch(() => [] as string[]);
    const extra = present.find((name) => !expected.has(name));
    if (extra) throw invalid(`Unexpected staged chunk ${extra}`);
    const top = await readdir(folder).catch(() => {
      throw invalid("Staging folder is missing");
    });
    const allowed = new Set(["chunks", "snapshot.json", "scene.psc1"]);
    const stray = top.find((name) => !allowed.has(name));
    if (stray) throw invalid(`Unexpected staged file ${stray}`);
    return {
      snapshot: receipt.snapshot
        ? await readVerified(join(folder, "snapshot.json"), receipt.snapshot, "snapshot")
        : null,
      chunks: new Map(await Promise.all(receipt.chunks.map((c) => readChunk(folder, c)))),
      scene: receipt.scene
        ? await readVerified(join(folder, "scene.psc1"), receipt.scene, "scene")
        : null,
    };
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
};

const sweepAbandonedSpaceStaging = async (root: string, nowMs = Date.now()) => {
  const names = await readdir(root).catch(() => [] as string[]);
  let removed = 0;
  for (const name of names.filter((n) => TOKEN.test(n))) {
    const info = await stat(join(root, name)).catch(() => null);
    if (info && nowMs - info.mtimeMs > ABANDONED_MS) {
      await rm(join(root, name), { recursive: true, force: true });
      removed++;
    }
  }
  return removed;
};

const RETIRED_CACHES = ["space-scenes", "space-linked-geometry"];

const deleteRetiredCache = (path: string) =>
  Effect.gen(function* () {
    if (!existsSync(path)) return;
    yield* Effect.tryPromise(() => rm(path, { recursive: true, force: true }));
    yield* Effect.logInfo(`space.cache deleted retired ${path}`);
  }).pipe(
    Effect.catch((error) => Effect.logWarning(`space.cache kept ${path}: ${String(error.cause)}`)),
  );

export function desktopSpaceStagingLayer(root: string): Layer.Layer<SpaceStagingInbox> {
  return Layer.effect(
    SpaceStagingInbox,
    Effect.promise(() => sweepAbandonedSpaceStaging(root)).pipe(
      Effect.andThen(
        Effect.forkScoped(
          Effect.forEach(RETIRED_CACHES, (name) => deleteRetiredCache(join(root, "..", name))),
        ),
      ),
      Effect.as(
        SpaceStagingInbox.of({
          take: (receipt) =>
            Effect.tryPromise({
              try: () => take(root, receipt),
              catch: (error) =>
                error instanceof SpaceStagingError
                  ? error
                  : invalid(`Staging could not be read: ${String(error)}`),
            }),
        }),
      ),
    ),
  );
}
