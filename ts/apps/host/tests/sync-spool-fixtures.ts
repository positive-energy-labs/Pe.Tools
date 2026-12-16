/**
 * The J5 sync spool as C# `SyncDigestStore` writes it (stored serializer: camelCase, nulls omitted,
 * defaults written), and one real host lifetime over it: desktop `pe.db` (AuthorityDb), desktop CAS
 * (BlobStore) and the Space observation store. Shared by the sync import suites; zero mocks.
 */
import { documentKeySchema, type DocumentBasisRef } from "@pe/host-contracts/agent";
import { AuthorityDb, BlobStore, SpaceObservations, spaceObservationsLayer } from "@pe/host-core";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";
import { Context, Effect, Layer } from "effect";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { desktopAuthorityDbLayer } from "../src/local/authority-db.ts";
import { desktopBlobStoreLayer } from "../src/local/blob-store.ts";
import { contentIdOf, type ElementVersionDigest } from "../src/sync-digest.ts";
import { settle } from "./effect-test.ts";

export const local1 = documentKeySchema.parse("doc:central-local-1");
export const local2 = documentKeySchema.parse("doc:central-local-2");
const fence = { incarnationId: "inc-1", openId: "open-1", keyEpoch: 0 };
export const basis = (revision: number, key = local1): DocumentBasisRef => ({
  key,
  source: key,
  fence,
  revision,
});

type Row = ElementVersionDigest["rows"][number];
export const wall = (x: number, guid = "11111111-1111-1111-1111-111111111111"): Row => ({
  elementId: 101,
  uniqueId: "wall-uid-101",
  versionGuid: guid,
  categoryId: -2000011,
  box: { minX: x, minY: 0, minZ: 0, maxX: x + 10, maxY: 0.5, maxZ: 10 },
});
export const duct: Row = {
  elementId: 202,
  uniqueId: "duct-uid-202",
  versionGuid: "22222222-2222-2222-2222-222222222222",
  categoryId: -2008000,
  box: { minX: 0, minY: 5, minZ: 8, maxX: 20, maxY: 6, maxZ: 9 },
};
export const digestOf = (rows: Row[], saves: number, key = local1, scope = "physical-v1") => ({
  documentKey: key,
  title: "Central",
  path: `C:\\models\\${key}.rvt`,
  documentVersionGuid: randomUUID(),
  numberOfSaves: saves,
  hasUnsavedChanges: false,
  rows,
  scope,
  source: key,
  schemaVersion: 2 as const,
});

const writer = { pid: 4242, startedAt: "2026-12-16T08:00:00.000Z" };
/** The failed outcome a later Revit writes once the occurrence's writer process is provably gone. */
const abandoned = (id: string) => ({
  id,
  outcome: "failed",
  reason:
    "Revit process 4242 (started 2026-12-16T08:00:00.0000000+00:00) exited before writing this sync's capture.",
  schema: "pe.sync-capture/1",
});
/** The digest bytes, then the capture outcome naming them, as the C# background write lands them. */
export const landCapture = (root: string, id: string, digest: ReturnType<typeof digestOf>) => {
  const bytes = gzipSync(JSON.stringify(digest));
  writeFileSync(join(root, `${id}.digest.json.gz`), bytes);
  writeFileSync(
    join(root, `${id}.capture.json`),
    JSON.stringify({
      id,
      outcome: "captured",
      scope: digest.scope,
      contentId: contentIdOf(digest),
      sha256: createHash("sha256").update(bytes).digest("hex"),
      sizeBytes: bytes.byteLength,
      rows: digest.rows.length,
      collectMs: 12,
      schema: "pe.sync-capture/1",
    }),
  );
};

/**
 * One sync as C# `SyncDigestStore` spools it. `capture: null` = the outcome has not landed (yet);
 * `"abandoned"` = a later Revit settled it after its writer process died.
 */
export const spool = (
  root: string,
  o: {
    at: string;
    after: DocumentBasisRef;
    status?: string;
    digest?: ReturnType<typeof digestOf>;
    capture?: Record<string, unknown> | null | "abandoned";
    gaps?: unknown[];
    /** Fixed when a test needs this occurrence to sort first in the scan. */
    id?: string;
  },
) => {
  mkdirSync(root, { recursive: true });
  const id = o.id ?? randomUUID();
  writeFileSync(
    join(root, `${id}.sync.json`),
    JSON.stringify({
      id,
      at: o.at,
      before: { ...o.after, revision: o.after.revision - 1 },
      after: o.after,
      status: o.status ?? "succeeded",
      synchronizer: "kait",
      gaps: o.gaps ?? [],
      writer,
      schema: "pe.sync-occurrence/1",
    }),
  );
  if (o.digest && o.capture === undefined) {
    landCapture(root, id, o.digest);
    return id;
  }
  if (o.digest)
    writeFileSync(join(root, `${id}.digest.json.gz`), gzipSync(JSON.stringify(o.digest)));
  if (o.capture !== null)
    writeFileSync(
      join(root, `${id}.capture.json`),
      JSON.stringify(
        o.capture === "abandoned"
          ? abandoned(id)
          : (o.capture ?? {
              id,
              outcome: "skipped",
              reason: "the synchronize ended failed",
              schema: "pe.sync-capture/1",
            }),
      ),
    );
  return id;
};

export const stack = (root: string) =>
  spaceObservationsLayer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        desktopAuthorityDbLayer(join(root, "pe.db"), { walCheckpointInterval: null }),
        desktopBlobStoreLayer(root),
      ),
    ),
  );
/** One host lifetime over `root`: the next call is a cold restart over the same pe.db and CAS. */
export const lifetime = <A, E>(
  root: string,
  body: Effect.Effect<A, E, AuthorityDb | BlobStore | SpaceObservations>,
) =>
  settle(
    Effect.scoped(
      Effect.flatMap(
        Layer.build(stack(root)),
        (ctx: Context.Context<AuthorityDb | BlobStore | SpaceObservations>) =>
          Effect.provide(body, ctx),
      ),
    ).pipe(
      Effect.ensuring(Effect.sync(() => closeSharedPeDb(join(root, "pe.db")))),
    ) as Effect.Effect<A, E>,
  );
export const fresh = () => {
  const root = mkdtempSync(join(tmpdir(), "pe-sync-handoff-"));
  return { root, spoolRoot: join(root, "cache", "sync-spool") };
};
