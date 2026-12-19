/**
 * Desktop `SpaceStagingInbox`: the private folder Revit writes one Space capture into before the host
 * ingests it. The root is the host's own (`<state>/cache/space-staging`, which Revit resolves through
 * `ProductRuntimeLayout.Cache`); a receipt names only a 32-hex token, never a path. Every file is
 * checked against the receipt (length, then SHA-256), unexpected files refuse, and the token folder
 * is removed whether or not ingestion succeeds. Folders a crashed or cancelled operation left behind
 * are swept at boot.
 */
import {
  SpaceStagingError,
  SpaceStagingInbox,
  type SpaceStagedFile,
  type SpaceStagingReceipt,
  type StagedSpaceCapture,
} from "@pe/host-core";
import { Effect, Layer } from "effect";
import { createHash } from "node:crypto";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";

const TOKEN = /^[0-9a-f]{32}$/;
/** A token folder older than this at boot belongs to an operation that can no longer finish. */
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
    if (receipt.ifcDirect) allowed.add("ifc-direct.json");
    const stray = top.find((name) => !allowed.has(name));
    if (stray) throw invalid(`Unexpected staged file ${stray}`);
    return {
      snapshot: receipt.snapshot
        ? await readVerified(join(folder, "snapshot.json"), receipt.snapshot, "snapshot")
        : null,
      chunks: await Promise.all(
        receipt.chunks.map((c) =>
          readVerified(join(folder, "chunks", `${c.sha256}.pesg`), c, `chunk ${c.sha256}`),
        ),
      ),
      scene: receipt.scene
        ? await readVerified(join(folder, "scene.psc1"), receipt.scene, "scene")
        : null,
      ifcDirect: receipt.ifcDirect
        ? await readVerified(join(folder, "ifc-direct.json"), receipt.ifcDirect, "ifc-direct")
        : null,
    };
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
};

/** Remove token folders an interrupted operation abandoned; leave anything not shaped like one. */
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

export function desktopSpaceStagingLayer(root: string): Layer.Layer<SpaceStagingInbox> {
  return Layer.effect(
    SpaceStagingInbox,
    Effect.promise(() => sweepAbandonedSpaceStaging(root)).pipe(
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
          discardToken: (token) =>
            TOKEN.test(token)
              ? Effect.promise(() =>
                  rm(join(root, token), { recursive: true, force: true }).catch(() => {}),
                )
              : Effect.void,
        }),
      ),
    ),
  );
}
