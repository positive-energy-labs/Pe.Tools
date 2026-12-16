/**
 * J5 · Revisit a sync. Zero mocks: real `pe.db` (desktop AuthorityDb), real CAS (desktop BlobStore),
 * real Space observation store and real host facts, over a spool folder written in the exact spelling
 * C# `SyncDigestStore` uses (stored serializer: camelCase, nulls omitted, defaults written).
 */
import { documentKeySchema, type DocumentBasisRef } from "@pe/host-contracts/agent";
import {
  AuthorityDb,
  BlobStore,
  HeavyReadCache,
  SPACE_OBSERVATION_SCHEMA,
  SpaceObservations,
  sha256Hex,
  spaceObservationsLayer,
  type Sha256,
} from "@pe/host-core";
import {
  HEAVY_READ_KINDS,
  HeavyReadCacheLimits,
  bytesCacheCodec,
  cacheKey,
  heavyReadCacheLayer,
} from "@pe/host-core/cache";
import { createCasStore } from "@pe/host-internal/cas";
import { closeSharedPeDb, openPeDb, peDbSchema } from "@pe/host-internal/sqlite";
import { eq } from "drizzle-orm";
import { Context, Effect, Layer, Option } from "effect";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { expect, test } from "vite-plus/test";
import { desktopAuthorityDbLayer } from "../src/local/authority-db.ts";
import { settle } from "./effect-test.ts";
import { desktopBlobStoreLayer } from "../src/local/blob-store.ts";
import { desktopCacheDbLayer } from "../src/local/cache-db.ts";
import { projectShellTimeline } from "../src/reads/shell-timeline.ts";
import { contentIdOf, type ElementVersionDigest } from "../src/sync-digest.ts";
import {
  compareSyncOccurrences,
  importSyncSpool,
  listSyncOccurrences,
  timelineSyncs,
} from "../src/sync-handoff.ts";

const local1 = documentKeySchema.parse("doc:central-local-1");
const local2 = documentKeySchema.parse("doc:central-local-2");
const fence = { incarnationId: "inc-1", openId: "open-1", keyEpoch: 0 };
const basis = (revision: number, key = local1): DocumentBasisRef => ({
  key,
  source: key,
  fence,
  revision,
});

type Row = ElementVersionDigest["rows"][number];
const wall = (x: number, guid = "11111111-1111-1111-1111-111111111111"): Row => ({
  elementId: 101,
  uniqueId: "wall-uid-101",
  versionGuid: guid,
  categoryId: -2000011,
  box: { minX: x, minY: 0, minZ: 0, maxX: x + 10, maxY: 0.5, maxZ: 10 },
});
const duct: Row = {
  elementId: 202,
  uniqueId: "duct-uid-202",
  versionGuid: "22222222-2222-2222-2222-222222222222",
  categoryId: -2008000,
  box: { minX: 0, minY: 5, minZ: 8, maxX: 20, maxY: 6, maxZ: 9 },
};
const digestOf = (rows: Row[], saves: number, key = local1, scope = "physical-v1") => ({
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
const landCapture = (root: string, id: string, digest: ReturnType<typeof digestOf>) => {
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
const spool = (
  root: string,
  o: {
    at: string;
    after: DocumentBasisRef;
    status?: string;
    digest?: ReturnType<typeof digestOf>;
    capture?: Record<string, unknown> | null | "abandoned";
    gaps?: unknown[];
  },
) => {
  mkdirSync(root, { recursive: true });
  const id = randomUUID();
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

const stack = (root: string) =>
  spaceObservationsLayer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        desktopAuthorityDbLayer(join(root, "pe.db"), { walCheckpointInterval: null }),
        desktopBlobStoreLayer(root),
      ),
    ),
  );
/** One host lifetime over `root`: the next call is a cold restart over the same pe.db and CAS. */
const lifetime = <A, E>(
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
const fresh = () => {
  const root = mkdtempSync(join(tmpdir(), "pe-sync-handoff-"));
  return { root, spoolRoot: join(root, "cache", "sync-spool") };
};
const syncFacts = (root: string) => {
  const db = openPeDb(join(root, "pe.db"));
  try {
    return db.db
      .select()
      .from(peDbSchema.hostFact)
      .where(eq(peDbSchema.hostFact.kind, "document-sync"))
      .all()
      .map((row) => JSON.parse(row.payloadJson) as { id: string });
  } finally {
    db.close();
  }
};

test("syncs spooled while the host was down import at boot, once, and the spool empties", async () => {
  const { root, spoolRoot } = fresh();
  const a = spool(spoolRoot, {
    at: "2026-12-16T10:00:00.000Z",
    after: basis(4),
    digest: digestOf([wall(0), duct], 7),
  });
  const b = spool(spoolRoot, { at: "2026-12-16T10:05:00.000Z", after: basis(5), status: "failed" });
  const report = await lifetime(root, importSyncSpool(spoolRoot));
  expect([...report.imported].sort()).toEqual([a, b].sort());
  expect(readdirSync(spoolRoot)).toEqual([]);
  // Second boot, second scan: nothing to import, still one row and one fact per sync.
  const again = await lifetime(root, importSyncSpool(spoolRoot));
  expect(again.imported).toEqual([]);
  const rows = await lifetime(root, listSyncOccurrences(local1));
  expect(rows.map((r) => [r.id, r.status, r.capture.outcome])).toEqual([
    [a, "succeeded", "captured"],
    [b, "failed", "skipped"],
  ]);
  expect(
    syncFacts(root)
      .map((f) => f.id)
      .sort(),
  ).toEqual([a, b].sort());
  rmSync(root, { recursive: true, force: true });
});

test("a crash between the blob put and the commit, or after the commit, imports exactly once with no orphan reference", async () => {
  const { root, spoolRoot } = fresh();
  const id = spool(spoolRoot, {
    at: "2026-12-16T10:00:00.000Z",
    after: basis(4),
    digest: digestOf([wall(0)], 7),
  });
  await expect(
    lifetime(
      root,
      importSyncSpool(spoolRoot, {
        beforeCommit: () => {
          throw new Error("host killed after the blob landed");
        },
      }),
    ),
  ).rejects.toThrow("host killed");
  // Nothing committed, nothing deleted: the spool still holds the sync.
  expect(await lifetime(root, listSyncOccurrences(local1))).toEqual([]);
  expect(readdirSync(spoolRoot).length).toBe(3);
  // Next boot commits, then dies before deleting the spool: the files are delivered a second time.
  await expect(
    lifetime(
      root,
      importSyncSpool(spoolRoot, {
        afterCommit: () => {
          throw new Error("host killed after the commit");
        },
      }),
    ),
  ).rejects.toThrow("host killed");
  expect(readdirSync(spoolRoot).length).toBe(3);
  const report = await lifetime(root, importSyncSpool(spoolRoot));
  expect(report.imported).toEqual([id]);
  expect(readdirSync(spoolRoot)).toEqual([]);
  const rows = await lifetime(root, listSyncOccurrences(local1));
  expect(rows.length).toBe(1);
  const [row] = rows;
  expect(createCasStore(root).has(row!.capture.blob!.sha256)).toBe(true);
  expect(syncFacts(root).map((f) => f.id)).toEqual([id]);
  rmSync(root, { recursive: true, force: true });
});

test("a capture that lands hours after its sync, while its writer still runs, imports as captured and leaves nothing behind", async () => {
  const { root, spoolRoot } = fresh();
  // A dense model on a slow disk: the occurrence is hours old and its capture has not landed yet.
  const slow = spool(spoolRoot, {
    at: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
    after: basis(4),
    capture: null,
  });
  const first = await lifetime(root, importSyncSpool(spoolRoot));
  expect([first.imported, first.waiting]).toEqual([[], [slow]]);
  expect(await lifetime(root, listSyncOccurrences(local1))).toEqual([]);
  // The writer finishes: digest bytes, then the capture outcome.
  landCapture(spoolRoot, slow, digestOf([wall(0)], 7));
  const second = await lifetime(root, importSyncSpool(spoolRoot));
  expect(second.imported).toEqual([slow]);
  const rows = await lifetime(root, listSyncOccurrences(local1));
  expect(rows.map((r) => [r.id, r.capture.outcome, r.capture.blob !== null])).toEqual([
    [slow, "captured", true],
  ]);
  expect(readdirSync(spoolRoot)).toEqual([]);
  rmSync(root, { recursive: true, force: true });
});

test("capture files left behind by a committed sync are removed, never imported twice", async () => {
  const { root, spoolRoot } = fresh();
  const digest = digestOf([wall(0)], 7);
  const id = spool(spoolRoot, { at: "2026-12-16T10:00:00.000Z", after: basis(4), digest });
  await lifetime(root, importSyncSpool(spoolRoot));
  // A host killed between deleting the occurrence and its capture files leaves these behind.
  landCapture(spoolRoot, id, digest);
  await lifetime(root, importSyncSpool(spoolRoot));
  expect(readdirSync(spoolRoot)).toEqual([]);
  expect((await lifetime(root, listSyncOccurrences(local1))).map((r) => r.id)).toEqual([id]);
  expect(syncFacts(root).map((f) => f.id)).toEqual([id]);
  rmSync(root, { recursive: true, force: true });
});

test("identical content after an undo is two occurrences with one ContentId; the diff names the moved wall", async () => {
  const { root, spoolRoot } = fresh();
  const first = spool(spoolRoot, {
    at: "2026-12-16T10:00:00.000Z",
    after: basis(4),
    digest: digestOf([wall(0), duct], 7),
  });
  const moved = spool(spoolRoot, {
    at: "2026-12-16T10:10:00.000Z",
    after: basis(6),
    digest: digestOf([wall(3, "33333333-3333-3333-3333-333333333333"), duct], 8),
  });
  // The other local synchronizes after an undo: same inventory, different document, different bytes.
  const undone = spool(spoolRoot, {
    at: "2026-12-16T10:20:00.000Z",
    after: basis(9, local2),
    digest: digestOf([wall(0), duct], 9, local2),
  });
  await lifetime(root, importSyncSpool(spoolRoot));
  const [a] = await lifetime(root, listSyncOccurrences(local1)).then((r) =>
    r.filter((o) => o.id === first),
  );
  const [c] = await lifetime(root, listSyncOccurrences(local2));
  expect(c!.id).toBe(undone);
  expect(c!.id).not.toBe(a!.id);
  expect(c!.capture.contentId).toBe(a!.capture.contentId);
  expect(c!.capture.blob!.sha256).not.toBe(a!.capture.blob!.sha256);

  const result = await lifetime(root, compareSyncOccurrences(first, moved));
  if (result.status !== "compared") throw Error(JSON.stringify(result));
  expect(result.diff.moved).toEqual([{ uniqueId: "wall-uid-101", elementId: 101 }]);
  expect([result.diff.arrived, result.diff.departed, result.diff.changed]).toEqual([[], [], []]);
  expect(result.diff.unchanged).toBe(1);
  rmSync(root, { recursive: true, force: true });
});

test("mixed scopes refuse; a missing blob is a dated gap; a capture whose writer died is a recorded failure", async () => {
  const { root, spoolRoot } = fresh();
  const physical = spool(spoolRoot, {
    at: "2026-12-16T10:00:00.000Z",
    after: basis(4),
    digest: digestOf([wall(0)], 7),
  });
  const diagnostic = spool(spoolRoot, {
    at: "2026-12-16T10:01:00.000Z",
    after: basis(5),
    digest: digestOf([wall(0)], 8, local1, "all-elements"),
  });
  // Revit wrote the occurrence and died before the digest; the next Revit settled it as failed.
  const crashed = spool(spoolRoot, {
    at: "2026-12-16T09:00:00.000Z",
    after: basis(3),
    capture: "abandoned",
  });
  const pending = spool(spoolRoot, {
    at: new Date().toISOString(),
    after: basis(10),
    capture: null,
  });
  const report = await lifetime(root, importSyncSpool(spoolRoot));
  expect(report.waiting).toEqual([pending]);
  expect(existsSync(join(spoolRoot, `${pending}.sync.json`))).toBe(true);
  const rows = await lifetime(root, listSyncOccurrences(local1));
  const crash = rows.find((r) => r.id === crashed)!;
  expect([crash.capture.outcome, crash.capture.blob]).toEqual(["failed", null]);
  expect(crash.capture.reason).toMatch(/exited before writing this sync's capture/);

  await expect(lifetime(root, compareSyncOccurrences(physical, diagnostic))).rejects.toMatchObject({
    problem: "sync.mixed-scope",
  });
  // Evicting the retained byte (an operator wiping the CAS) leaves a dated gap, never another snapshot.
  const evicted = rows.find((r) => r.id === physical)!;
  rmSync(createCasStore(root).pathOf(evicted.capture.blob!.sha256));
  const gap = await lifetime(root, compareSyncOccurrences(physical, diagnostic));
  expect(gap).toEqual({
    status: "gap",
    gaps: [
      { occurrenceId: physical, at: evicted.at, reason: "The retained capture bytes are missing." },
    ],
  });
  const crashGap = await lifetime(root, compareSyncOccurrences(crashed, physical));
  expect(crashGap.status).toBe("gap");
  rmSync(root, { recursive: true, force: true });
});

test("a corrupted or mislabelled digest is recorded as a failed capture, not stored under its claim", async () => {
  const { root, spoolRoot } = fresh();
  const digest = digestOf([wall(0)], 7);
  const id = spool(spoolRoot, {
    at: "2026-12-16T10:00:00.000Z",
    after: basis(4),
    digest,
    capture: null,
  });
  const bytes = gzipSync(JSON.stringify(digest));
  writeFileSync(
    join(spoolRoot, `${id}.capture.json`),
    JSON.stringify({
      id,
      outcome: "captured",
      scope: "physical-v1",
      contentId: "0".repeat(64),
      sha256: sha256Hex(bytes),
      sizeBytes: bytes.byteLength,
      schema: "pe.sync-capture/1",
    }),
  );
  await lifetime(root, importSyncSpool(spoolRoot));
  const [row] = await lifetime(root, listSyncOccurrences(local1));
  expect([row!.capture.outcome, row!.capture.blob, row!.capture.contentId]).toEqual([
    "failed",
    null,
    null,
  ]);
  expect(row!.capture.reason).toMatch(/content ID/);
  rmSync(root, { recursive: true, force: true });
});

const spaceCapture = (host: DocumentBasisRef, observedAt: string) => {
  const mesh = new TextEncoder().encode(`wall mesh at ${host.revision}`);
  return {
    manifest: {
      schema: SPACE_OBSERVATION_SCHEMA,
      inputSchema: "pe.space-capture/1",
      ruleVersion: "space-rules/1",
      observedAt,
      host,
      sources: [
        {
          placement: { hostDocumentKey: host.key, linkUniqueId: null },
          basis: host,
          availability: "loaded",
          toHost: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          openWorksets: "",
        },
      ],
      regions: [],
      chunks: [
        {
          sha256: sha256Hex(mesh),
          sizeBytes: mesh.byteLength,
          sourceDocumentKey: host.key,
          uniqueId: "wall-uid-101",
          versionGuid: "v1",
          representation: "native-mesh",
        },
      ],
      scene: null,
      replay: {
        schemaVersion: 1,
        observedAt,
        ruleVersion: "space-rules/1",
        region: { hostDocumentKey: host.key, fence: host.fence, revision: host.revision },
        chunks: [{ sha256: sha256Hex(mesh), byteLength: mesh.byteLength }],
      },
    },
    chunks: [mesh],
    scene: null,
  };
};

test("the Timeline shows each sync and joins Space only at the exact After basis, never by time", async () => {
  const { root, spoolRoot } = fresh();
  const ids = [4, 6, 8].map((revision, i) =>
    spool(spoolRoot, {
      at: `2026-12-16T10:0${i * 2}:00.000Z`,
      after: basis(revision),
      digest: digestOf([wall(i === 1 ? 3 : 0), duct], revision),
    }),
  );
  const failed = spool(spoolRoot, {
    at: "2026-12-16T10:07:00.000Z",
    after: basis(7),
    status: "succeeded",
    capture: "abandoned",
    gaps: [{ fromRevision: 6, toRevision: 7, reason: "incomplete-edit", count: 1 }],
  });
  const timeline = await lifetime(
    root,
    Effect.gen(function* () {
      yield* importSyncSpool(spoolRoot);
      const store = yield* SpaceObservations;
      const dated = { standing: "dated" } as const;
      // Exactly the middle sync's After basis, taken an hour later.
      const exact = yield* store.publish(spaceCapture(basis(6), "2026-12-16T11:02:00.000Z"), dated);
      // A different revision of the same opening, one second from the middle sync: must not join.
      yield* store.publish(spaceCapture(basis(5), "2026-12-16T10:02:01.000Z"), dated);
      const syncs = yield* timelineSyncs([local1]);
      return {
        exact: exact.record.observationId,
        view: projectShellTimeline(local1, [], [], [], syncs),
        syncs,
      };
    }),
  );
  const rows = timeline.view.events.filter((e) => e.kind === "document-sync");
  // The sync whose writer died before its capture is its own row, named as a gap with its missing interval.
  expect(rows.map((e) => e.source.id)).toEqual([ids[0], ids[1], ids[2], failed]);
  expect(rows.map((e) => e.label)).toEqual([
    "Sync succeeded · first retained capture · by kait",
    "Sync succeeded · content changed since the previous capture · by kait",
    "Sync succeeded · content changed since the previous capture · by kait",
    "Sync succeeded · gap · capture failed · by kait",
  ]);
  expect(rows[3]!.detail).toMatch(/exited before writing.*Gap incomplete-edit: revisions 6–7/);
  const middle = rows[1]!;
  if (middle.target?.kind !== "sync") throw Error("sync target expected");
  expect(middle.target.observations).toEqual([timeline.exact]);
  expect(rows[0]!.target).toMatchObject({ observations: [] });
  expect(rows[2]!.target).toMatchObject({ observations: [] });
  // `space.query` replays at this sync by its exact After basis (Wave 3 selector), the same lookup.
  expect(middle.target.after).toEqual(basis(6));
  rmSync(root, { recursive: true, force: true });
});

test("the host ContentId matches the C# vector (SyncOccurrenceTests.SharedVector)", () => {
  const digest = {
    ...digestOf([], 1, documentKeySchema.parse("k")),
    rows: [
      {
        elementId: 9,
        uniqueId: "b-uid",
        versionGuid: "22222222-2222-2222-2222-222222222222",
        categoryId: 5,
        box: null,
      },
      {
        elementId: 7,
        uniqueId: "a-uid",
        versionGuid: "AAAAAAAA-1111-1111-1111-111111111111",
        categoryId: 4,
        box: {
          minX: -0.0078125,
          minY: 1.23456789,
          minZ: 0,
          maxX: 0.0078125,
          maxY: 1e-7,
          maxZ: -12345.6789,
        },
      },
    ],
  };
  expect(contentIdOf(digest)).toBe(
    "2214013582dcdd987afaf7510d737ef940903fd8083f1a50d82191557d19d2f4",
  );
});

test("host cache eviction, reclaim and a wiped cache.db never touch a retained sync capture", async () => {
  const { root, spoolRoot } = fresh();
  const digest = digestOf([wall(0), duct], 7);
  const first = spool(spoolRoot, { at: "2026-12-16T10:00:00.000Z", after: basis(4), digest });
  const second = spool(spoolRoot, {
    at: "2026-12-16T10:05:00.000Z",
    after: basis(5),
    digest: digestOf([wall(3), duct], 8),
  });
  const pool = join(root, "cache", "pool");
  const withCache = Layer.mergeAll(
    stack(root),
    heavyReadCacheLayer.pipe(
      Layer.provide(
        Layer.succeed(HeavyReadCacheLimits, {
          ...HeavyReadCacheLimits.defaultValue(),
          maxBytes: 64,
        }),
      ),
      Layer.provide(desktopCacheDbLayer(join(root, "cache", "cache.db"), pool)),
    ),
  );
  await settle(
    Effect.scoped(
      Effect.flatMap(
        Layer.build(withCache),
        (ctx: Context.Context<AuthorityDb | BlobStore | HeavyReadCache>) =>
          Effect.gen(function* () {
            yield* importSyncSpool(spoolRoot);
            const [row] = yield* listSyncOccurrences(local1);
            const bytes = Option.getOrThrow(
              yield* (yield* BlobStore).get(row!.capture.blob!.sha256 as Sha256),
            );
            // The same SHA-256 lands in the disposable pool, then is evicted, scoped out and reclaimed.
            const cache = yield* HeavyReadCache;
            const key = cacheKey(HEAVY_READ_KINDS.spaceScene, local1, "same-bytes");
            yield* cache.put(key, bytesCacheCodec, bytes);
            yield* cache.put(
              cacheKey(HEAVY_READ_KINDS.spaceScene, local1, "filler"),
              bytesCacheCodec,
              new Uint8Array(200),
            );
            yield* cache.invalidateScope(local1);
            yield* cache.reclaim;
            const result = yield* compareSyncOccurrences(first, second);
            expect(result.status).toBe("compared");
          }).pipe(Effect.provide(ctx)),
      ),
    ).pipe(Effect.ensuring(Effect.sync(() => closeSharedPeDb(join(root, "pe.db"))))),
  );
  rmSync(join(root, "cache"), { recursive: true, force: true });
  const after = await lifetime(root, compareSyncOccurrences(first, second));
  expect(after.status).toBe("compared");
  rmSync(root, { recursive: true, force: true });
});
