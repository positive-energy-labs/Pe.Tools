import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  actionReceiptSchema,
  actionStatusSchema,
  documentKeySchema,
  feedDep,
  touchedSchema,
  type ActionReceipt,
  type DocumentBasisRef,
} from "@pe/host-contracts/agent";
import {
  ActionJournal,
  AuthorityDb,
  BlobStore,
  HeavyReadCache,
  hostCoreLayer,
  RequestIdentity,
  RevitFleet,
  RevitTransport,
  SPACE_OBSERVATION_SCHEMA,
  SpaceObservations,
  sha256Hex,
  spaceObservationsLayer,
  writer,
  type Command,
  type RevitSessionRef,
  type VerifiedSpaceObservation,
  type WireRequest,
} from "@pe/host-core";
import {
  HEAVY_READ_KINDS,
  HeavyReadCacheLimits,
  bytesCacheCodec,
  cacheKey,
  heavyReadCacheLayer,
} from "@pe/host-core/cache";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { createCasStore } from "@pe/host-internal/cas";
import { closeSharedPeDb, openPeDb, peDbSchema } from "@pe/host-internal/sqlite";
import { eq } from "drizzle-orm";
import { Context, Deferred, Effect, Exit, Fiber, Layer, Option, Queue, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect, test } from "vite-plus/test";
import { desktopAuthorityDbLayer } from "../src/local/authority-db.ts";
import { desktopBlobStoreLayer } from "../src/local/blob-store.ts";
import { desktopCacheDbLayer } from "../src/local/cache-db.ts";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { feedResponse } from "../src/feed.ts";
import { HostFacts, persistedReceiptSchema } from "../src/host-facts.ts";
import { actionDrainer } from "../src/receipt-export.ts";
import { projectShellTimeline } from "../src/reads/shell-timeline.ts";
import { buildRuns } from "../src/runs.ts";
import { effectTest } from "./effect-test.ts";

test("the tail delivers startup commits in order, protects export, bounds replay and closes streams after final flush", async () => {
  const root = mkdtempSync(join(tmpdir(), "pe-facts-"));
  const db = openPeDb(join(root, "pe.db"));
  let cursor = 0;
  const facts = new HostFacts(() => db, Date.now, undefined, {
    page: 2,
    retainFacts: 3,
    receiptCursor: () => cursor,
  });
  const read = (key: string) => ({ kind: "reading", key, dep: feedDep.shell }) as const;
  const connect = (after: number) =>
    feedResponse(facts, new Request("http://pe/feed?after=" + after));
  try {
    const seen: number[] = [];
    facts.subscribe(({ seq }) => {
      seen.push(seq);
      if (seq === 1) facts.append(read("listener"));
    });
    db.transaction("core.write", (tx) =>
      tx
        .insert(peDbSchema.hostFact)
        .values(
          Array.from({ length: 5 }, (_, i) => ({
            kind: "reading",
            payloadJson: JSON.stringify(read(String(i))),
            createdMs: Date.now(),
          })),
        )
        .run(),
    );
    await facts.flush();
    expect(seen).toEqual([1, 2, 3, 4, 5, 6]);
    expect(facts.floor).toBe(1);
    cursor = 6;
    await facts.appendAll([read("seven"), read("eight")]);
    await facts.flush();
    expect(facts.floor).toBe(6);
    const gap = connect(0);
    const replay = connect(5);
    const slow = connect(8);
    await facts.appendAll([read("x".repeat(4 * 1024 * 1024))]);
    await facts.flush();
    // Closing on backpressure is observable before host shutdown.
    expect((await slow.text()).match(/^id: \d+/gm)).toEqual(["id: 9"]);
    const final = connect(9);
    facts.append(read("last"));
    await facts.close();
    expect(await gap.text()).toContain('event: gap\ndata: {"seq":8}');
    expect((await replay.text()).match(/^id: \d+/gm)).toEqual(["id: 6", "id: 7", "id: 8", "id: 9"]);
    expect(await final.text()).toContain("id: 10");
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  } finally {
    await facts.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

effectTest(
  "export drains only terminal recognized actions admitted after boot, with the journal's durable join",
  () =>
    Effect.gen(function* () {
      const ctx = yield* Layer.build(
        hostCoreLayer().pipe(Layer.provideMerge(createInMemoryTestLayer().layer)),
      );
      const db = Context.get(ctx, AuthorityDb);
      const journal = Context.get(ctx, ActionJournal);
      const human = {
        requestId: crypto.randomUUID(),
        caller: { kind: "human", via: "cli" },
        readOnly: false,
      } as const;
      const run = (id: string, key = "host.ops.catalog") =>
        Effect.gen(function* () {
          const command: Command<null, null> = {
            key,
            bind: () =>
              Effect.succeed({
                target: { kind: "host" },
                claims: [],
                consumes: [],
                footprint: [],
                prepared: null,
              }),
            run: () => Effect.succeed({ result: true }),
          };
          const receipt = yield* journal.execute(command, null, yield* writer(human), {
            id,
            wait: true,
          });
          expect(receipt.state).toBe("succeeded");
        }).pipe(
          Effect.provide(ctx),
          Effect.provideService(RequestIdentity, human),
          Effect.provide(FeedDepsNoopLayer),
        );
      yield* run("before");
      const boot = yield* db.read((tx) => tx.select().from(peDbSchema.command).get()!.firstSeq);
      const events: Record<string, unknown>[] = [];
      const drainer = actionDrainer(
        db,
        boot,
        {
          installId: crypto.randomUUID(),
          processSessionId: crypto.randomUUID(),
          component: "host",
          lane: "dev",
          version: "dev",
          build: "dev",
          commit: "a".repeat(40),
        },
        (event) => events.push(event.properties),
      );
      yield* run("unknown", "test.unknown");
      yield* run("after");
      yield* drainer.drainActions();
      yield* drainer.drainActions();
      const kv = yield* db.read((tx) => tx.select().from(peDbSchema.kv).all());
      const opaque = (kind: string) =>
        kv.find((row) => row.ns === "opaque" && row.key === JSON.stringify([kind, "after"]))?.value;
      expect(opaque("action")).toBeTruthy();
      expect(opaque("action-request")).toBeTruthy();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        op: "host.ops.catalog",
        outcome: "succeeded",
        action_id: opaque("action"),
        request_id: opaque("action-request"),
      });
      expect(drainer.actionCursor()).toBeGreaterThan(boot);
    }),
);

/* ── Space observations: real pe.db + real CAS, restart, failure, staleness, corruption, cache ── */

const hostKey = documentKeySchema.parse("doc:space-host");
const linkKey = documentKeySchema.parse("doc:space-link");
const opening = { incarnationId: "inc-1", openId: "open-1", keyEpoch: 0 };
const reopened = { incarnationId: "inc-1", openId: "open-2", keyEpoch: 0 };
const hostBasis = (revision: number, fence = opening): DocumentBasisRef => ({
  key: hostKey,
  source: hostKey,
  fence,
  revision,
});
const linkBasis: DocumentBasisRef = {
  key: linkKey,
  source: linkKey,
  fence: { incarnationId: "inc-1", openId: "link-open", keyEpoch: 0 },
  revision: 3,
};
const moved = (x: number) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1];
const bytes = (text: string) => new TextEncoder().encode(text);
const wallMesh = bytes("wall-1 mesh triangles");
const ductMesh = bytes("duct-9 mesh triangles, read once, placed twice");
const scenePsc1 = bytes("PSC1 scene picture bytes");

/** One source as Revit read it (C# `SourceObservation`, null members omitted). */
const observedSource = (
  basis: DocumentBasisRef,
  linkUniqueId: string | null,
  toHost: number[],
) => ({
  placement: { hostDocumentKey: hostKey, ...(linkUniqueId ? { linkUniqueId } : {}) },
  documentKey: basis.key,
  revision: { kind: "observed", changeRevision: basis.revision, opening: basis.fence, basis },
  toHost,
  availability: "loaded",
  openWorksets: "",
});

const captureOf = (revision: number, observedAt: string, fence = opening) => {
  const host = hostBasis(revision, fence);
  const chunk = (data: Uint8Array, sourceDocumentKey: typeof hostKey, uniqueId: string) => ({
    sha256: sha256Hex(data),
    sizeBytes: data.byteLength,
    sourceDocumentKey,
    uniqueId,
    versionGuid: `${uniqueId}-v1`,
    representation: "native-mesh" as const,
  });
  return {
    manifest: {
      schema: SPACE_OBSERVATION_SCHEMA,
      origin: { kind: "observed" },
      inputSchema: "pe.space-capture/1",
      ruleVersion: "space-rules/1",
      observedAt,
      host,
      sources: [
        {
          placement: { hostDocumentKey: hostKey, linkUniqueId: null },
          basis: host,
          availability: "loaded",
          toHost: moved(0),
          openWorksets: "",
        },
        ...["link-a", "link-b"].map((linkUniqueId, i) => ({
          placement: { hostDocumentKey: hostKey, linkUniqueId },
          basis: linkBasis,
          availability: "loaded",
          toHost: moved(10 * (i + 1)),
          openWorksets: "",
        })),
      ],
      chunks: [chunk(wallMesh, hostKey, "wall-1"), chunk(ductMesh, linkKey, "duct-9")],
      scene: { sha256: sha256Hex(scenePsc1), sizeBytes: scenePsc1.byteLength },
      replay: {
        schemaVersion: 1,
        observedAt,
        ruleVersion: "space-rules/1",
        frame: "host-internal-ft",
        basis: {
          hostDocumentKey: hostKey,
          fence,
          revision,
          // C# `SourceObservation`s as Newtonsoft writes them: the rows `sources` reduces.
          sources: [
            observedSource(host, null, moved(0)),
            ...["link-a", "link-b"].map((linkUniqueId, i) =>
              observedSource(linkBasis, linkUniqueId, moved(10 * (i + 1))),
            ),
          ],
        },
        searches: [
          {
            boxes: [{ minX: 0, minY: 0, minZ: 0, maxX: 30, maxY: 10, maxZ: 10 }],
            detail: "mesh",
            rules: {
              sources: ["Host", "RevitLink"],
              categories: ["Ducts", "Walls"],
              kinds: ["Solid", "Mesh"],
              layers: [],
              exclusions: [],
            },
            omissions: [],
          },
        ],
        coverage: [],
        sources: [null, "link-a", "link-b"].map((linkUniqueId, sourceIndex) => ({
          sourceIndex,
          kind: linkUniqueId ? "RevitLink" : "Host",
          placement: { hostDocumentKey: hostKey, linkUniqueId },
          documentKey: linkUniqueId ? linkKey : hostKey,
          elements: [],
        })),
        chunks: [wallMesh, ductMesh].map((b) => ({
          sha256: sha256Hex(b),
          byteLength: b.byteLength,
        })),
      },
    },
    chunks: new Map([wallMesh, ductMesh].map((b) => [sha256Hex(b), b])),
    scene: scenePsc1,
  };
};

/** Desktop shell ports exactly as `localPortsLayer` builds them; `pool` overrides the cache pool. */
const spaceStack = (root: string, options: { pool?: string; maxBytes?: number } = {}) => {
  const ports = Layer.mergeAll(
    desktopAuthorityDbLayer(join(root, "pe.db"), { walCheckpointInterval: null }),
    desktopBlobStoreLayer(root),
    desktopCacheDbLayer(join(root, "cache", "cache.db"), options.pool),
  );
  const cache =
    options.maxBytes === undefined
      ? heavyReadCacheLayer
      : heavyReadCacheLayer.pipe(
          Layer.provide(
            Layer.succeed(HeavyReadCacheLimits, {
              ...HeavyReadCacheLimits.defaultValue(),
              maxBytes: options.maxBytes,
            }),
          ),
        );
  return Layer.mergeAll(spaceObservationsLayer, cache).pipe(Layer.provideMerge(ports));
};
/** One host lifetime: build, run, close every handle (the next call is a cold restart). */
const lifetime = <A, E>(
  root: string,
  body: (
    ctx: Context.Context<SpaceObservations | HeavyReadCache | BlobStore | AuthorityDb>,
  ) => Effect.Effect<A, E>,
  options?: { pool?: string; maxBytes?: number },
) =>
  Effect.scoped(Effect.flatMap(Layer.build(spaceStack(root, options)), body)).pipe(
    Effect.ensuring(Effect.sync(() => closeSharedPeDb(join(root, "pe.db")))),
  );
const authorityPath = (root: string, sha: string) => createCasStore(root).pathOf(sha);
const spaceRoot = () => mkdtempSync(join(tmpdir(), "pe-space-obs-"));
const verified = (read: Option.Option<VerifiedSpaceObservation>) => {
  const value = Option.getOrThrow(read);
  if (value.kind !== "verified") throw Error(`expected verified, got ${JSON.stringify(value)}`);
  return value;
};

effectTest(
  "a published Space observation survives restart and reads back verified by id, latest and exact basis",
  () =>
    Effect.gen(function* () {
      const root = spaceRoot();
      const capture = captureOf(7, "2026-12-16T10:00:00.000Z");
      const { geometryChunk, pendingGeometry } = peDbSchema;
      const published = yield* lifetime(root, (ctx) =>
        Effect.gen(function* () {
          const result = yield* Context.get(ctx, SpaceObservations).publish(capture);
          // A second publication died after staging bytes, before publishing a manifest.
          const stale = bytes("abandoned payload");
          const sha = sha256Hex(stale);
          yield* Context.get(ctx, AuthorityDb).tx("interrupted geometry batch", (tx) => {
            tx.insert(geometryChunk)
              .values({ sha, bytes: stale })
              .returning({ sha: geometryChunk.sha })
              .all();
            tx.insert(pendingGeometry).values({ sha, writer: "interrupted" }).returning().all();
          });
          return result;
        }),
      );
      expect(published.created).toBe(true);
      expect(published.record.basisId).toMatch(/^[0-9a-f]{64}$/);
      const id = published.record.observationId;
      yield* lifetime(root, (ctx) =>
        Effect.gen(function* () {
          const store = Context.get(ctx, SpaceObservations);
          const db = Context.get(ctx, AuthorityDb);
          expect(yield* db.read((tx) => tx.select().from(pendingGeometry).all())).toEqual([]);
          expect(
            yield* db.read((tx) => tx.select({ sha: geometryChunk.sha }).from(geometryChunk).all()),
          ).toHaveLength(2);
          const read = verified(yield* store.readVerifiedObservation(id));
          expect(read.manifest).toEqual(capture.manifest);
          expect(read.chunks.map((c) => new TextDecoder().decode(c.bytes))).toEqual([
            "wall-1 mesh triangles",
            "duct-9 mesh triangles, read once, placed twice",
          ]);
          expect(read.scene).toEqual(scenePsc1);
          expect(
            (yield* store.getByBasisId(published.record.basisId)).map((r) => r.observationId),
          ).toEqual([id]);
          expect((yield* store.getByBasis(hostBasis(7))).map((r) => r.observationId)).toEqual([id]);
          // Exact basis: any one field off is a different basis, never a nearby match.
          expect(yield* store.getByBasis(hostBasis(8))).toEqual([]);
          expect(yield* store.getByBasis(hostBasis(7, reopened))).toEqual([]);
          expect(yield* store.getByBasis({ ...hostBasis(7), source: linkKey })).toEqual([]);
          // Republishing the same capture overwrites nothing.
          const again = yield* store.publish(capture);
          expect(again).toEqual({ record: published.record, created: false });
        }),
      );
      rmSync(root, { recursive: true, force: true });
    }),
);

effectTest(
  "an explicit id miss is None, never the latest; corrupt geometry is a dated gap and a lost picture a scoped one",
  () =>
    Effect.gen(function* () {
      const root = spaceRoot();
      yield* lifetime(root, (ctx) =>
        Effect.gen(function* () {
          const store = Context.get(ctx, SpaceObservations);
          const { record } = yield* store.publish(captureOf(7, "2026-12-16T10:00:00.000Z"));
          const unknown = sha256Hex("no such capture");
          expect(yield* store.getById(unknown)).toEqual(Option.none());
          expect(yield* store.readVerifiedObservation(unknown)).toEqual(Option.none());

          // Same length, different bytes: only the digest can tell.
          const wall = sha256Hex(wallMesh);
          const flipped = Buffer.from(wallMesh);
          flipped[0] = flipped[0]! ^ 0xff;
          const chunks = peDbSchema.geometryChunk;
          const db = Context.get(ctx, AuthorityDb);
          const changed = yield* db.tx("damage chunk", (tx) =>
            tx.update(chunks).set({ bytes: flipped }).where(eq(chunks.sha, wall)).returning().get(),
          );
          expect(changed?.bytes.byteLength).toBe(wallMesh.byteLength);
          expect(
            Option.getOrThrow(yield* store.readVerifiedObservation(record.observationId)),
          ).toEqual({
            kind: "gap",
            record,
            gaps: [
              {
                role: "chunk",
                sha256: sha256Hex(wallMesh),
                reason: "corrupt",
                observedAt: "2026-12-16T10:00:00.000Z",
              },
            ],
          });
          const repair = () => store.publish(captureOf(7, "2026-12-16T10:00:00.000Z"));
          expect(yield* repair()).toEqual({ record, created: false });
          verified(yield* store.readVerifiedObservation(record.observationId));
          yield* db.tx("lose chunk", (tx) =>
            tx.delete(chunks).where(eq(chunks.sha, wall)).returning().all(),
          );
          const missing = Option.getOrThrow(
            yield* store.readVerifiedObservation(record.observationId),
          );
          expect(missing.kind === "gap" && missing.gaps).toMatchObject([
            { role: "chunk", sha256: wall, reason: "missing" },
          ]);
          expect(yield* repair()).toEqual({ record, created: false });
          verified(yield* store.readVerifiedObservation(record.observationId));
          unlinkSync(authorityPath(root, sha256Hex(scenePsc1)));
          // A lost picture is scoped to the picture: verified geometry still replays.
          expect(
            Option.getOrThrow(yield* store.readVerifiedObservation(record.observationId)),
          ).toMatchObject({
            kind: "verified",
            record,
            scene: null,
            sceneGap: {
              role: "scene",
              sha256: sha256Hex(scenePsc1),
              reason: "missing",
              observedAt: "2026-12-16T10:00:00.000Z",
            },
          });
          // A corrupt manifest is a gap too, never a parse of damaged text.
          const manifestPath = authorityPath(root, record.observationId);
          const manifest = readFileSync(manifestPath);
          writeFileSync(manifestPath, Buffer.from(manifest).fill(0x20, 0, 1));
          const damaged = Option.getOrThrow(
            yield* store.readVerifiedObservation(record.observationId),
          );
          expect(damaged.kind === "gap" && damaged.gaps.map((g) => [g.role, g.reason])).toEqual([
            ["manifest", "corrupt"],
          ]);
        }),
      );
      rmSync(root, { recursive: true, force: true });
    }),
);

effectTest(
  "publication interrupted or failing between durable bytes and commit leaves no reference",
  () =>
    Effect.gen(function* () {
      const root = spaceRoot();
      const capture = captureOf(7, "2026-12-16T10:00:00.000Z");
      const kvRows = (ctx: Context.Context<AuthorityDb>) =>
        Context.get(ctx, AuthorityDb).read((db) =>
          db
            .select()
            .from(peDbSchema.kv)
            .all()
            .filter((row) => row.ns.startsWith("space_obs")),
        );
      const manifestText = (bytesIn: Uint8Array) =>
        new TextDecoder().decode(bytesIn).startsWith('{"chunks"');
      // The real desktop CAS, with the manifest write held open (interrupt) or refused (failure).
      const held = (mode: "hold" | "fail", landed: Deferred.Deferred<void>) =>
        Layer.effect(
          BlobStore,
          Effect.map(BlobStore, (real) =>
            BlobStore.of({
              ...real,
              put: (data, durable) =>
                manifestText(data)
                  ? mode === "hold"
                    ? Deferred.succeed(landed, undefined).pipe(Effect.andThen(Effect.never))
                    : Effect.die("disk full while writing the manifest")
                  : real.put(data, durable),
            }),
          ),
        ).pipe(Layer.provide(desktopBlobStoreLayer(root)));
      for (const mode of ["hold", "fail"] as const) {
        const landed = yield* Deferred.make<void>();
        const stack = spaceObservationsLayer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              desktopAuthorityDbLayer(join(root, "pe.db"), { walCheckpointInterval: null }),
              held(mode, landed),
            ),
          ),
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            const ctx = yield* Layer.build(stack);
            const fiber = yield* Effect.forkChild(
              Context.get(ctx, SpaceObservations).publish(capture),
            );
            if (mode === "hold") {
              yield* Deferred.await(landed);
              yield* Fiber.interrupt(fiber);
            }
            const exit = yield* Fiber.await(fiber);
            expect(Exit.isSuccess(exit)).toBe(false);
            expect(existsSync(authorityPath(root, sha256Hex(ductMesh)))).toBe(false);
            const db = Context.get(ctx, AuthorityDb);
            expect(
              yield* db.read((tx) => tx.select().from(peDbSchema.geometryChunk).all()),
            ).toEqual([]);
            expect(
              yield* db.read((tx) => tx.select().from(peDbSchema.pendingGeometry).all()),
            ).toEqual([]);
            expect(yield* kvRows(ctx)).toEqual([]);
          }),
        ).pipe(Effect.ensuring(Effect.sync(() => closeSharedPeDb(join(root, "pe.db")))));
      }
      // After restart the store is empty and a clean publication succeeds.
      yield* lifetime(root, (ctx) =>
        Effect.gen(function* () {
          const store = Context.get(ctx, SpaceObservations);
          expect(yield* store.getByBasis(hostBasis(7))).toEqual([]);
          const { record } = yield* store.publish(capture);
          verified(yield* store.readVerifiedObservation(record.observationId));
        }),
      );
      rmSync(root, { recursive: true, force: true });
    }),
);

effectTest(
  "every capture is evidence of its own opening and model state; a mosaic is refused whole",
  () =>
    Effect.gen(function* () {
      const root = spaceRoot();
      yield* lifetime(root, (ctx) =>
        Effect.gen(function* () {
          const store = Context.get(ctx, SpaceObservations);
          const newer = yield* store.publish(captureOf(9, "2026-12-16T11:00:00.000Z", reopened));
          // An older capture of the earlier opening is kept, indexed only under its own basis.
          const older = yield* store.publish(captureOf(7, "2026-12-16T10:00:00.000Z"));
          expect(newer.record.basisId).not.toBe(older.record.basisId);
          expect(
            (yield* store.getByBasis(hostBasis(9, reopened))).map((r) => r.observationId),
          ).toEqual([newer.record.observationId]);
          expect(
            (yield* store.getByBasisId(older.record.basisId)).map((r) => r.observationId),
          ).toEqual([older.record.observationId]);
          // A capture whose replay basis disagrees with manifest.host is refused whole.
          const mosaic = captureOf(11, "2026-12-16T13:00:00.000Z", reopened);
          const invalid = yield* Effect.flip(
            store.publish({
              ...mosaic,
              manifest: {
                ...mosaic.manifest,
                replay: {
                  ...mosaic.manifest.replay,
                  basis: { ...mosaic.manifest.replay.basis, revision: 10 },
                },
              },
            }),
          );
          expect(invalid.problem).toBe("space.invalid");
        }),
      );
      rmSync(root, { recursive: true, force: true });
    }),
);

effectTest(
  "cache eviction, age and byte pruning and a cache.db reset reclaim disposable bytes; retained shared digests stay readable",
  () =>
    Effect.gen(function* () {
      const root = spaceRoot();
      const pool = join(root, "cache", "disposable");
      const poolPath = (sha: string) => createCasStore(pool).pathOf(sha);
      const sceneSha = sha256Hex(scenePsc1);
      const filler = bytes("x".repeat(64));
      const sceneKey = cacheKey(HEAVY_READ_KINDS.spaceScene, "doc:space-host", sceneSha);
      let id = "";
      // Byte limit: the cache holds at most one of these entries.
      yield* lifetime(
        root,
        (ctx) =>
          Effect.gen(function* () {
            const store = Context.get(ctx, SpaceObservations);
            const cache = Context.get(ctx, HeavyReadCache);
            id = (yield* store.publish(captureOf(7, "2026-12-16T10:00:00.000Z"))).record
              .observationId;
            // The same PSC1 digest now lives in both pools.
            yield* cache.put(sceneKey, bytesCacheCodec, scenePsc1);
            expect(existsSync(poolPath(sceneSha))).toBe(true);
            expect(existsSync(authorityPath(root, sceneSha))).toBe(true);
            yield* TestClock.adjust("1 second");
            yield* cache.put(
              cacheKey(HEAVY_READ_KINDS.spaceScene, "doc:space-host", "filler"),
              bytesCacheCodec,
              filler,
            );
            // Oldest out: the disposable copy is gone; the retained copy is intact.
            expect(yield* cache.get(sceneKey, bytesCacheCodec)).toEqual(Option.none());
            expect(existsSync(poolPath(sceneSha))).toBe(false);
            verified(yield* store.readVerifiedObservation(id));
          }),
        { maxBytes: 80 },
      );
      yield* lifetime(root, (ctx) =>
        Effect.gen(function* () {
          const store = Context.get(ctx, SpaceObservations);
          const cache = Context.get(ctx, HeavyReadCache);
          // Scope eviction leaves an unreferenced byte; reclaim unlinks it.
          yield* cache.put(sceneKey, bytesCacheCodec, scenePsc1);
          yield* cache.invalidateScope("doc:space-host");
          expect(existsSync(poolPath(sceneSha))).toBe(true);
          expect((yield* cache.reclaim).blobs).toBeGreaterThanOrEqual(1);
          expect(existsSync(poolPath(sceneSha))).toBe(false);
          // Age: thirty-one days later the next write prunes the stale entry.
          yield* cache.put(sceneKey, bytesCacheCodec, scenePsc1);
          yield* TestClock.adjust("31 days");
          yield* cache.put(
            cacheKey(HEAVY_READ_KINDS.spaceScene, "doc:space-host", "fresh"),
            bytesCacheCodec,
            filler,
          );
          expect(existsSync(poolPath(sceneSha))).toBe(false);
          expect(existsSync(poolPath(sha256Hex(filler)))).toBe(true);
          verified(yield* store.readVerifiedObservation(id));
          yield* cache.put(sceneKey, bytesCacheCodec, scenePsc1);
        }),
      );
      // Reset: cache.db is wiped while the host is down; the next open sweeps every orphan byte.
      expect(existsSync(poolPath(sceneSha))).toBe(true);
      for (const suffix of ["", "-wal", "-shm"])
        rmSync(join(root, "cache", `cache.db${suffix}`), { force: true });
      yield* lifetime(root, (ctx) =>
        Effect.gen(function* () {
          expect(existsSync(poolPath(sceneSha))).toBe(false);
          expect(existsSync(poolPath(sha256Hex(filler)))).toBe(false);
          const read = verified(
            yield* Context.get(ctx, SpaceObservations).readVerifiedObservation(id),
          );
          expect(read.scene).toEqual(scenePsc1);
        }),
      );
      rmSync(root, { recursive: true, force: true });
    }),
);

effectTest(
  "existing SQLite receipts with basis:null and new receipts without basis survive reopen with truthful evidence while rejecting dead hold/basis/unauthorized shapes",
  () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "pe-receipt-reopen-"));
      const dbPath = join(root, "pe.db");
      const doc = documentKeySchema.parse("doc:reopen-receipt-model");
      const fence = { incarnationId: "inc-reopen", openId: "open-reopen", keyEpoch: 1 };
      const legacyId = "00000000-0000-4000-8000-000000000701";
      const liveId = "00000000-0000-4000-8000-000000000702";
      const nowIso = "2026-12-21T14:00:00.000Z";
      const nowMs = Date.parse(nowIso);
      const wrote = touchedSchema.parse({
        kind: "wrote",
        transactions: ["Heal duct"],
        added: 2,
        modified: 1,
        deleted: 0,
      });
      const legacyReceipt = {
        id: legacyId,
        key: "ducts.heal",
        caller: { kind: "human" as const, via: "local" as const },
        target: { kind: "document" as const, key: doc, fence },
        input: { group: "g1" },
        startedAt: nowIso,
        basis: null,
        effects: [],
        consumes: [],
        prepared: { state: "unprepared" as const },
        recovery: [],
        retirements: "none" as const,
        state: "succeeded" as const,
        result: { healed: 2 },
        steps: [
          {
            id: "step-legacy-1",
            key: "ducts.heal.apply",
            kind: "native" as const,
            transport: "bridge" as const,
            input: { group: "g1" },
            state: "succeeded" as const,
            result: { healed: 2 },
            touched: wrote,
            bridgeReply: "touched" as const,
          },
        ],
      };

      const human = {
        requestId: crypto.randomUUID(),
        caller: { kind: "human", via: "local" },
        readOnly: false,
      } as const;

      const coreLayer = () =>
        hostCoreLayer().pipe(
          Layer.provideMerge(
            Layer.mergeAll(createInMemoryTestLayer().layer, desktopAuthorityDbLayer(dbPath)),
          ),
        );
      const withCore = <A, E>(
        body: (
          ctx: Context.Context<Layer.Success<ReturnType<typeof coreLayer>>>,
        ) => Effect.Effect<A, E, never>,
      ) =>
        Effect.scoped(
          Effect.gen(function* () {
            const ctx = yield* Layer.build(coreLayer());
            return yield* body(ctx);
          }),
        ).pipe(Effect.ensuring(Effect.sync(() => closeSharedPeDb(dbPath))));

      yield* Effect.gen(function* () {
        // 1. Seed a pre-cut SQLite row carrying `basis: null` and run one new live command through ActionJournal.
        yield* withCore((ctx) =>
          Effect.gen(function* () {
            const db = Context.get(ctx, AuthorityDb);
            const journal = Context.get(ctx, ActionJournal);
            yield* db.tx("test.seed-legacy-basis-null", (tx) => {
              const { seq } = tx
                .insert(peDbSchema.hostFact)
                .values({
                  kind: "receipt",
                  payloadJson: JSON.stringify({
                    id: legacyId,
                    deps: [feedDep.receipts(doc)],
                    receipt: legacyReceipt,
                  }),
                  createdMs: nowMs,
                })
                .returning({ seq: peDbSchema.hostFact.seq })
                .get();
              tx.insert(peDbSchema.command)
                .values({
                  id: legacyId,
                  receiptId: legacyId,
                  revision: 1,
                  key: legacyReceipt.key,
                  intentSha: "a".repeat(64),
                  runRef: null,
                  state: "succeeded",
                  dispatchedMs: nowMs,
                  receiptJson: JSON.stringify(legacyReceipt),
                  firstSeq: seq,
                  createdMs: nowMs,
                  updatedMs: nowMs,
                })
                .run();
            });

            const liveCommand: Command<{ readonly note: string }, { readonly note: string }> = {
              key: "ducts.size",
              bind: (input) =>
                Effect.succeed({
                  prepared: input,
                  claims: [],
                  consumes: [],
                  footprint: [],
                  target: { kind: "document", key: doc, fence },
                }),
              run: () => Effect.succeed({ result: { sized: true } }),
            };
            const liveReceipt = yield* Effect.gen(function* () {
              return yield* journal.execute(
                liveCommand,
                { note: "post-cut" },
                yield* writer(human),
                {
                  id: liveId,
                  wait: true,
                },
              );
            }).pipe(
              Effect.provide(ctx),
              Effect.provideService(RequestIdentity, human),
              Effect.provide(FeedDepsNoopLayer),
            );
            expect(liveReceipt.state).toBe("succeeded");
            expect("basis" in liveReceipt).toBe(false);
          }),
        );

        // 2. Reopen SQLite from scratch and verify both rows survive with full truthful evidence.
        yield* withCore((ctx) =>
          Effect.gen(function* () {
            const journal = Context.get(ctx, ActionJournal);
            const db = Context.get(ctx, AuthorityDb);
            const rawLive = yield* db.read((tx) =>
              tx
                .select({ receiptJson: peDbSchema.command.receiptJson })
                .from(peDbSchema.command)
                .where(eq(peDbSchema.command.id, liveId))
                .get(),
            );
            expect(rawLive).toBeDefined();
            expect("basis" in JSON.parse(rawLive!.receiptJson)).toBe(false);

            const rows = yield* journal
              .read({ document: doc })
              .pipe(Effect.provideService(RequestIdentity, human));
            const decoded = actionReceiptSchema.array().parse(rows);
            expect(decoded.map((r) => r.id).sort()).toEqual([legacyId, liveId]);
            const reopenedLegacy = decoded.find((r) => r.id === legacyId)!;
            expect(reopenedLegacy).toMatchObject({
              id: legacyId,
              state: "succeeded",
              basis: null,
              result: { healed: 2 },
              steps: [{ id: "step-legacy-1", state: "succeeded", touched: wrote }],
            });
            expect(actionStatusSchema.parse(reopenedLegacy).id).toBe(legacyId);
            const reopenedLive = decoded.find((r) => r.id === liveId)!;
            expect(reopenedLive).toMatchObject({
              id: liveId,
              state: "succeeded",
              result: { sized: true },
            });
            expect("basis" in reopenedLive).toBe(false);
          }),
        );

        const db = openPeDb(dbPath);
        const facts = new HostFacts(() => db, Date.now);
        yield* Effect.promise(async () => {
          try {
            const replayed = facts.read(0);
            expect(replayed.gap).toBe(false);
            const receiptEntries = replayed.entries.filter(
              (entry) =>
                entry.event.kind === "receipt" && entry.event.receipt.body.kind === "action",
            );
            const receiptIds = new Set(
              receiptEntries.map((entry) =>
                entry.event.kind === "receipt" && entry.event.receipt.body.kind === "action"
                  ? entry.event.receipt.body.value.id
                  : "",
              ),
            );
            expect([...receiptIds].sort()).toEqual([legacyId, liveId]);

            const stream = feedResponse(facts, new Request("http://pe/feed?after=0"));
            await facts.close();
            const body = await stream.text();
            expect(body).toContain(legacyId);
            expect(body).toContain(liveId);
            expect(body).not.toContain('"held":');

            const timeline = projectShellTimeline(doc, [], replayed.entries);
            expect(timeline.events.map((e) => [e.source.id, e.kind])).toEqual(
              expect.arrayContaining([
                [legacyId, "run-succeeded"],
                [liveId, "run-succeeded"],
              ]),
            );

            const { result: _droppedResult, steps: legacySteps, ...legacyHeader } = legacyReceipt;
            const { result: _droppedStepResult, ...legacyStepHeader } = legacySteps[0]!;
            const failedLegacy = actionReceiptSchema.parse({
              ...legacyHeader,
              state: "failed",
              error: "Restore failed",
              status: 500,
              steps: [
                {
                  ...legacyStepHeader,
                  state: "failed",
                  error: "Restore failed",
                  status: 500,
                  touched: {
                    kind: "restoreFailed",
                    views: [{ view: { documentKey: doc, uniqueId: "v1", id: 1 }, left: ["crop"] }],
                  },
                },
              ],
            });
            const registerRows = buildRuns(
              { receipts: [{ revision: 1, action: failedLegacy }], works: [], machine: null },
              nowMs,
            );
            expect(registerRows.some((r) => r.verb === "restoreFailed")).toBe(true);
            expect(registerRows.every((r) => !("basis" in r))).toBe(true);
          } finally {
            await facts.close();
            db.close();
          }
        });

        // 3. Dead basis arms, held refusals, and unauthorized touched values are strictly rejected.
        expect(
          actionReceiptSchema.safeParse({
            ...legacyReceipt,
            basis: { kind: "grant", thread: "t1", headRevision: 1, lifetime: { key: doc, fence } },
          }).success,
        ).toBe(false);
        expect(
          actionReceiptSchema.safeParse({
            ...legacyReceipt,
            basis: { kind: "full-access", thread: "t1", lifetime: { key: doc, fence } },
          }).success,
        ).toBe(false);
        expect(
          actionReceiptSchema.safeParse({
            ...legacyReceipt,
            refusal: {
              kind: "held",
              act: "synchronize",
              message: "Held: sync",
              identity: { documentKey: doc, origin: null },
            },
          }).success,
        ).toBe(false);
        expect(
          touchedSchema.safeParse({
            kind: "unauthorized",
            transactions: ["bad"],
            added: 1,
            modified: 0,
            deleted: 0,
          }).success,
        ).toBe(false);
        expect(
          persistedReceiptSchema.safeParse({
            schema: 1,
            id: legacyId,
            revision: 1,
            at: nowIso,
            stamp: null,
            join: { requestId: legacyId },
            body: {
              kind: "action",
              value: { ...legacyReceipt, basis: { kind: "human" } },
            },
          }).success,
        ).toBe(false);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            closeSharedPeDb(dbPath);
            rmSync(root, { recursive: true, force: true });
          }),
        ),
      );
    }),
);

effectTest(
  "W1-RECEIPT-REOPEN: pre-existing persisted failed touched.unauthorized receipts (SDK & bridge, multi-step, core & legacy host_fact) normalize to wrote on read without disk rewrite while live wire strictly rejects unauthorized",
  () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "pe-unauth-reopen-"));
      const dbPath = join(root, "pe.db");
      const doc = documentKeySchema.parse("doc:reopen-unauth-regression");
      const fence = { incarnationId: "inc-unauth-reg", openId: "open-unauth-reg", keyEpoch: 1 };
      const sessionId = "revit-unauth-reg";
      const sdkFailedId = "00000000-0000-4000-8000-000000000801";
      const bridgeLegacyId = "00000000-0000-4000-8000-000000000802";
      const normalId = "00000000-0000-4000-8000-000000000803";
      const scriptHeldId = "00000000-0000-4000-8000-000000000804";
      const nowIso = "2026-12-21T14:55:00.000Z";
      const nowMs = Date.parse(nowIso);
      const failureMsg =
        "'test.read.leaky' is a Read and committed 'Stray Edit' (added 2, modified 1, deleted 0). The change was not rolled back.";
      const rawUnauthorized = {
        kind: "unauthorized" as const,
        transactions: ["Stray Edit"],
        added: 2,
        modified: 1,
        deleted: 0,
      };
      const expectedNormalized = touchedSchema.parse({
        kind: "wrote",
        transactions: ["Stray Edit"],
        added: 2,
        modified: 1,
        deleted: 0,
      });
      const normalWrote = touchedSchema.parse({
        kind: "wrote",
        transactions: ["Normal Edit"],
        added: 1,
        modified: 0,
        deleted: 0,
      });

      const sdkRunning = {
        id: sdkFailedId,
        key: "test.leaky",
        caller: { kind: "human" as const, via: "local" as const },
        target: { kind: "document" as const, key: doc, fence, session: sessionId },
        input: { probe: "leaky" },
        startedAt: nowIso,
        basis: null,
        effects: [],
        consumes: [],
        prepared: { state: "unprepared" as const },
        recovery: [],
        retirements: "none" as const,
        state: "running" as const,
        steps: [],
      };
      const sdkFailed = {
        ...sdkRunning,
        state: "failed" as const,
        error: failureMsg,
        status: 500,
        steps: [
          {
            id: "step-sdk-0",
            key: "test.read.preflight",
            kind: "native" as const,
            transport: "sdk" as const,
            input: {},
            state: "succeeded" as const,
            result: { ok: true },
            opReceipt: {
              requestId: "step-sdk-0",
              key: "test.read.preflight",
              pid: 4242,
              processStartUtc: nowIso,
              verdict: "ok",
            },
            touched: { kind: "none" as const },
          },
          {
            id: "step-sdk-1",
            key: "test.read.leaky",
            kind: "native" as const,
            transport: "sdk" as const,
            input: {},
            state: "failed" as const,
            error: failureMsg,
            status: 500,
            opReceipt: {
              requestId: "step-sdk-1",
              key: "test.read.leaky",
              pid: 4242,
              processStartUtc: nowIso,
              verdict: "failed",
            },
            touched: rawUnauthorized,
          },
        ],
      };
      const bridgeLegacyFailed = {
        id: bridgeLegacyId,
        key: "test.bridge.leaky",
        caller: { kind: "pea" as const, context: "ctx-1", thread: "thread-1" },
        target: { kind: "document" as const, key: doc, fence },
        input: {},
        startedAt: nowIso,
        basis: null,
        effects: [],
        consumes: [],
        prepared: { state: "unprepared" as const },
        recovery: [],
        retirements: "none" as const,
        state: "failed" as const,
        error: failureMsg,
        status: 500,
        steps: [
          {
            id: "step-bridge-0",
            key: "test.bridge.preflight",
            kind: "native" as const,
            transport: "bridge" as const,
            input: {},
            state: "succeeded" as const,
            result: { ok: true },
            touched: { kind: "none" as const },
            bridgeReply: "touched" as const,
          },
          {
            id: "step-bridge-1",
            key: "test.bridge.leaky",
            kind: "native" as const,
            transport: "bridge" as const,
            input: {},
            state: "failed" as const,
            error: failureMsg,
            status: 500,
            touched: rawUnauthorized,
            bridgeReply: "touched" as const,
          },
        ],
      };
      const normalSucceeded = {
        id: normalId,
        key: "test.normal",
        caller: { kind: "human" as const, via: "local" as const },
        target: { kind: "document" as const, key: doc, fence, session: sessionId },
        input: {},
        startedAt: nowIso,
        basis: null,
        effects: [],
        consumes: [],
        prepared: { state: "unprepared" as const },
        recovery: [],
        retirements: "none" as const,
        state: "succeeded" as const,
        result: { ok: true },
        steps: [
          {
            id: "step-normal-0",
            key: "test.write.normal",
            kind: "native" as const,
            transport: "sdk" as const,
            input: {},
            state: "succeeded" as const,
            result: { ok: true },
            opReceipt: {
              requestId: "step-normal-0",
              key: "test.write.normal",
              pid: 4242,
              processStartUtc: nowIso,
              verdict: "ok",
            },
            touched: normalWrote,
          },
        ],
      };
      const scriptHeldResult = {
        status: "Succeeded",
        held: "Held, not done: saving this project document is the person's to do.",
        heldDetails: {
          origin: { threadId: "t-script", runId: "r-script" },
          documents: [{ act: "synchronize", documentKey: doc }],
        },
      };
      const historicalScriptHeld = {
        id: scriptHeldId,
        key: "scripting.execute",
        caller: { kind: "pea" as const, context: "ctx-2", thread: "t-script" },
        target: { kind: "document" as const, key: doc, fence, session: sessionId },
        input: { sourcePath: "src/Save.cs" },
        startedAt: nowIso,
        basis: null,
        effects: [],
        consumes: [],
        prepared: { state: "unprepared" as const },
        recovery: [],
        retirements: "none" as const,
        state: "succeeded" as const,
        result: scriptHeldResult,
        steps: [],
      };

      const human = {
        requestId: crypto.randomUUID(),
        caller: { kind: "human", via: "local" },
        readOnly: false,
      } as const;
      const sdkIntentSha = sha256Hex("sdk-unauth-intent");
      const coreLayer = () =>
        hostCoreLayer().pipe(
          Layer.provideMerge(
            Layer.mergeAll(createInMemoryTestLayer().layer, desktopAuthorityDbLayer(dbPath)),
          ),
        );
      const withCore = <A, E>(
        body: (
          ctx: Context.Context<Layer.Success<ReturnType<typeof coreLayer>>>,
        ) => Effect.Effect<A, E, never>,
      ) =>
        Effect.scoped(
          Effect.gen(function* () {
            const ctx = yield* Layer.build(coreLayer());
            return yield* body(ctx);
          }),
        ).pipe(Effect.ensuring(Effect.sync(() => closeSharedPeDb(dbPath))));

      yield* Effect.gen(function* () {
        // 1. Persist pre-cut rows into real file-backed pe.db (core + legacy envelope host_fact).
        yield* withCore((ctx) =>
          Effect.gen(function* () {
            const db = Context.get(ctx, AuthorityDb);
            yield* db.tx("test.seed-precut-unauthorized", (tx) => {
              const sRun = tx
                .insert(peDbSchema.hostFact)
                .values({
                  kind: "receipt",
                  payloadJson: JSON.stringify({
                    id: sdkFailedId,
                    deps: [feedDep.receipts(doc)],
                    receipt: sdkRunning,
                  }),
                  createdMs: nowMs,
                })
                .returning({ seq: peDbSchema.hostFact.seq })
                .get();
              tx.insert(peDbSchema.hostFact)
                .values({
                  kind: "receipt",
                  payloadJson: JSON.stringify({
                    id: sdkFailedId,
                    deps: [feedDep.receipts(doc)],
                    receipt: sdkFailed,
                  }),
                  createdMs: nowMs + 100,
                })
                .run();
              tx.insert(peDbSchema.command)
                .values({
                  id: sdkFailedId,
                  receiptId: sdkFailedId,
                  revision: 2,
                  key: sdkFailed.key,
                  intentSha: sdkIntentSha,
                  runRef: null,
                  state: "failed",
                  dispatchedMs: nowMs,
                  receiptJson: JSON.stringify(sdkFailed),
                  firstSeq: sRun.seq,
                  createdMs: nowMs,
                  updatedMs: nowMs + 100,
                })
                .run();

              const sBridge = tx
                .insert(peDbSchema.hostFact)
                .values({
                  kind: "receipt",
                  payloadJson: JSON.stringify({
                    schema: 1,
                    id: bridgeLegacyId,
                    revision: 1,
                    at: new Date(nowMs + 200).toISOString(),
                    stamp: null,
                    join: { requestId: bridgeLegacyId },
                    body: { kind: "action", value: bridgeLegacyFailed },
                  }),
                  createdMs: nowMs + 200,
                })
                .returning({ seq: peDbSchema.hostFact.seq })
                .get();
              tx.insert(peDbSchema.command)
                .values({
                  id: bridgeLegacyId,
                  receiptId: bridgeLegacyId,
                  revision: 1,
                  key: bridgeLegacyFailed.key,
                  intentSha: "c".repeat(64),
                  runRef: null,
                  state: "failed",
                  dispatchedMs: nowMs + 200,
                  receiptJson: JSON.stringify(bridgeLegacyFailed),
                  firstSeq: sBridge.seq,
                  createdMs: nowMs + 200,
                  updatedMs: nowMs + 200,
                })
                .run();

              const sNorm = tx
                .insert(peDbSchema.hostFact)
                .values({
                  kind: "receipt",
                  payloadJson: JSON.stringify({
                    id: normalId,
                    deps: [feedDep.receipts(doc)],
                    receipt: normalSucceeded,
                  }),
                  createdMs: nowMs + 300,
                })
                .returning({ seq: peDbSchema.hostFact.seq })
                .get();
              tx.insert(peDbSchema.command)
                .values({
                  id: normalId,
                  receiptId: normalId,
                  revision: 1,
                  key: normalSucceeded.key,
                  intentSha: "d".repeat(64),
                  runRef: null,
                  state: "succeeded",
                  dispatchedMs: nowMs + 300,
                  receiptJson: JSON.stringify(normalSucceeded),
                  firstSeq: sNorm.seq,
                  createdMs: nowMs + 300,
                  updatedMs: nowMs + 300,
                })
                .run();

              const sScript = tx
                .insert(peDbSchema.hostFact)
                .values({
                  kind: "receipt",
                  payloadJson: JSON.stringify({
                    id: scriptHeldId,
                    deps: [feedDep.receipts(doc)],
                    receipt: historicalScriptHeld,
                  }),
                  createdMs: nowMs + 400,
                })
                .returning({ seq: peDbSchema.hostFact.seq })
                .get();
              tx.insert(peDbSchema.command)
                .values({
                  id: scriptHeldId,
                  receiptId: scriptHeldId,
                  revision: 1,
                  key: historicalScriptHeld.key,
                  intentSha: "f".repeat(64),
                  runRef: null,
                  state: "succeeded",
                  dispatchedMs: nowMs + 400,
                  receiptJson: JSON.stringify(historicalScriptHeld),
                  firstSeq: sScript.seq,
                  createdMs: nowMs + 400,
                  updatedMs: nowMs + 400,
                })
                .run();
            });
          }),
        );

        const snapshotDisk = () => {
          const ro = openPeDb(dbPath);
          try {
            return sha256Hex(
              JSON.stringify({
                commands: ro.db
                  .select({
                    id: peDbSchema.command.id,
                    receiptJson: peDbSchema.command.receiptJson,
                  })
                  .from(peDbSchema.command)
                  .all(),
                facts: ro.db
                  .select({
                    seq: peDbSchema.hostFact.seq,
                    payloadJson: peDbSchema.hostFact.payloadJson,
                  })
                  .from(peDbSchema.hostFact)
                  .all(),
              }),
            );
          } finally {
            ro.close();
          }
        };
        const diskDigestBefore = snapshotDisk();

        // 2. Reopen SQLite from scratch and verify list, single lookup, replay/idempotence, and zero disk rewrite.
        yield* withCore((ctx) =>
          Effect.gen(function* () {
            const journal = Context.get(ctx, ActionJournal);
            const db = Context.get(ctx, AuthorityDb);

            const allRows = yield* journal
              .read({ document: doc })
              .pipe(Effect.provideService(RequestIdentity, human));
            expect(
              actionStatusSchema
                .array()
                .parse(allRows)
                .map((r) => r.id)
                .sort(),
            ).toEqual([sdkFailedId, bridgeLegacyId, normalId, scriptHeldId]);
            const decodedAll = actionReceiptSchema.array().parse(allRows);
            const sdkRow = decodedAll.find((r) => r.id === sdkFailedId)!;
            const bridgeRow = decodedAll.find((r) => r.id === bridgeLegacyId)!;
            const normRow = decodedAll.find((r) => r.id === normalId)!;
            const scriptRow = decodedAll.find((r) => r.id === scriptHeldId)!;
            expect(scriptRow).toMatchObject({
              id: scriptHeldId,
              state: "succeeded",
              result: scriptHeldResult,
            });
            expect(sdkRow).toMatchObject({
              id: sdkFailedId,
              state: "failed",
              error: failureMsg,
              steps: [
                { id: "step-sdk-0", touched: { kind: "none" } },
                { id: "step-sdk-1", state: "failed", touched: expectedNormalized },
              ],
            });
            expect(bridgeRow).toMatchObject({
              id: bridgeLegacyId,
              state: "failed",
              error: failureMsg,
              steps: [
                { id: "step-bridge-0", touched: { kind: "none" } },
                { id: "step-bridge-1", state: "failed", touched: expectedNormalized },
              ],
            });
            expect(normRow).toMatchObject({
              id: normalId,
              state: "succeeded",
              steps: [{ id: "step-normal-0", state: "succeeded", touched: normalWrote }],
            });
            // Single lookup and idempotent replay both yield normalized wrote evidence without raw old tag.
            const singleSdk = yield* journal
              .read({ id: sdkFailedId })
              .pipe(Effect.provideService(RequestIdentity, human));
            expect(actionReceiptSchema.array().parse(singleSdk)[0]).toEqual(sdkRow);
            const dummyCmd: Command<Record<string, unknown>, Record<string, unknown>> = {
              key: "test.leaky",
              bind: (input) =>
                Effect.succeed({
                  prepared: input,
                  claims: [],
                  consumes: [],
                  footprint: [],
                  target: { kind: "document", key: doc, fence, session: sessionId },
                }),
              run: () => Effect.succeed({ result: null }),
            };
            const replayedReceipt = yield* Effect.gen(function* () {
              return yield* journal.execute(dummyCmd, { probe: "leaky" }, yield* writer(human), {
                id: sdkFailedId,
                intentSha: sdkIntentSha,
                wait: true,
              });
            }).pipe(
              Effect.provide(ctx),
              Effect.provideService(RequestIdentity, human),
              Effect.provide(FeedDepsNoopLayer),
            );
            expect(actionReceiptSchema.parse(replayedReceipt)).toEqual(sdkRow);

            // Raw SQLite row on disk must remain untouched (no rewrite on disk).
            const rawDisk = yield* db.read((tx) =>
              tx
                .select({ receiptJson: peDbSchema.command.receiptJson })
                .from(peDbSchema.command)
                .where(eq(peDbSchema.command.id, sdkFailedId))
                .get(),
            );
            expect(JSON.parse(rawDisk!.receiptJson).steps[1].touched.kind).toBe("unauthorized");
          }),
        );

        // 3. Reopen publication replay, /feed SSE, Shell Timeline, and Register (buildRuns).
        const db = openPeDb(dbPath);
        const facts = new HostFacts(() => db, Date.now);
        yield* Effect.promise(async () => {
          try {
            const replayed = facts.read(0);
            expect(replayed.gap).toBe(false);
            const actionEntries = replayed.entries.filter(
              (e) => e.event.kind === "receipt" && e.event.receipt.body.kind === "action",
            );
            expect(actionEntries.length).toBe(5);
            const latestById = new Map<
              string,
              { readonly revision: number; readonly action: ActionReceipt }
            >();
            for (const entry of actionEntries) {
              if (entry.event.kind === "receipt" && entry.event.receipt.body.kind === "action") {
                const value = entry.event.receipt.body.value;
                latestById.set(value.id, { revision: entry.event.receipt.revision, action: value });
              }
            }
            expect(latestById.get(sdkFailedId)?.action.state).toBe("failed");
            expect(latestById.get(bridgeLegacyId)?.action.state).toBe("failed");
            expect(latestById.get(normalId)?.action.state).toBe("succeeded");
            expect(latestById.get(scriptHeldId)?.action).toMatchObject({
              id: scriptHeldId,
              state: "succeeded",
              result: scriptHeldResult,
            });

            const stream = feedResponse(facts, new Request("http://pe/feed?after=0"));
            await facts.close();
            const sse = await stream.text();
            expect(sse).toContain(`"id":"${sdkFailedId}","key":"test.leaky","state":"running"`);
            expect(sse).toContain(`"id":"${sdkFailedId}","key":"test.leaky","state":"failed"`);
            expect(sse).toContain(
              `"id":"${bridgeLegacyId}","key":"test.bridge.leaky","state":"failed"`,
            );
            expect(sse).toContain(`"id":"${normalId}","key":"test.normal","state":"succeeded"`);

            const timeline = projectShellTimeline(doc, [], replayed.entries);
            expect(timeline.events.map((e) => [e.source.id, e.kind])).toEqual([
              [sdkFailedId, "run-start"],
              [sdkFailedId, "run-failed"],
              [bridgeLegacyId, "run-failed"],
              [normalId, "run-succeeded"],
              [scriptHeldId, "run-succeeded"],
            ]);

            const registerRows = buildRuns(
              { receipts: [...latestById.values()], works: [], machine: null },
              nowMs,
            );
            // Failed writes surface as failed + native wrote card with exact counts; ordinary succeeded write produces no failure card.
            expect(registerRows.find((r) => r.key === `action:${sdkFailedId}`)).toMatchObject({
              group: "failed",
              verb: "failed",
            });
            expect(registerRows.find((r) => r.key === "native:step-sdk-1")).toMatchObject({
              group: "failed",
              verb: "wrote",
              detail: JSON.stringify(expectedNormalized),
            });
            expect(registerRows.find((r) => r.key === "native:step-bridge-1")).toMatchObject({
              group: "failed",
              verb: "wrote",
              detail: JSON.stringify(expectedNormalized),
            });
            expect(
              registerRows.some(
                (r) => r.key.includes(normalId) || r.key === "native:step-normal-0",
              ),
            ).toBe(false);
          } finally {
            await facts.close();
            db.close();
          }
        });

        // Stored rows in both command and host_fact must stay byte-identical on disk.
        expect(snapshotDisk()).toBe(diskDigestBefore);

        // 4. Strict live & broad schemas (touchedSchema, actionReceiptSchema, persistedReceiptSchema) all reject raw unauthorized, and malformed stored rows stay rejected.
        expect(touchedSchema.safeParse(rawUnauthorized).success).toBe(false);
        expect(actionReceiptSchema.safeParse(sdkFailed).success).toBe(false);
        expect(
          persistedReceiptSchema.safeParse({
            schema: 1,
            id: sdkFailedId,
            revision: 1,
            at: nowIso,
            stamp: null,
            join: { requestId: sdkFailedId },
            body: { kind: "action", value: sdkFailed },
          }).success,
        ).toBe(false);
        expect(
          persistedReceiptSchema.safeParse({
            schema: 1,
            id: sdkFailedId,
            revision: 1,
            at: nowIso,
            stamp: null,
            join: { requestId: sdkFailedId },
            body: {
              kind: "action",
              value: {
                ...sdkFailed,
                steps: [
                  {
                    ...sdkFailed.steps[1]!,
                    touched: { ...rawUnauthorized, extra: true },
                  },
                ],
              },
            },
          }).success,
        ).toBe(false);
        expect(
          persistedReceiptSchema.safeParse({
            schema: 1,
            id: sdkFailedId,
            revision: 1,
            at: nowIso,
            stamp: null,
            join: { requestId: sdkFailedId },
            body: {
              kind: "action",
              value: {
                ...sdkFailed,
                steps: [
                  {
                    ...sdkFailed.steps[1]!,
                    touched: { ...rawUnauthorized, added: -1 },
                  },
                ],
              },
            },
          }).success,
        ).toBe(false);

        // Live wire transport (RevitFleet + wire.ts) must strictly reject touched.unauthorized.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const rosterQ = yield* Queue.unbounded<{
              sessions: ReadonlyArray<RevitSessionRef>;
              complete: true;
            }>();
            const eventsQ = yield* Queue.unbounded<string>();
            const encoder = new TextEncoder();
            yield* Queue.offer(
              eventsQ,
              JSON.stringify({
                event: "snapshot",
                incarnationId: fence.incarnationId,
                seq: 0,
                documents: [
                  {
                    openId: fence.openId,
                    key: doc,
                    source: doc,
                    fence,
                    title: "Live.rvt",
                    path: "/models/Live.rvt",
                    isActive: true,
                    isFamilyDocument: false,
                    changeRevision: 1,
                    projectHome: null,
                    hosts: [],
                  },
                ],
              }),
            );
            yield* Queue.offer(rosterQ, {
              sessions: [
                {
                  sessionId,
                  sdkSessionId: "sdk-live-wire",
                  year: 2026,
                  process: { id: 9001, startUtcUnixMs: nowMs, instanceId: "inst-live-wire" },
                  buildStamp: "live-wire-test",
                  selector: {
                    lane: "dev",
                    serviceName: "live-wire-test",
                    sourceRoot: null,
                    installedRoot: null,
                  },
                },
              ],
              complete: true,
            });
            const transportLayer = Layer.succeed(
              RevitTransport,
              RevitTransport.of({
                roster: Stream.fromQueue(rosterQ),
                events: () => Stream.fromQueue(eventsQ),
                exchange: (_sid: string, req: WireRequest) => {
                  const reqBody = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {};
                  const reqId = String(reqBody.requestId ?? "");
                  const key = String(reqBody.key ?? "");
                  const isBridge = key === "test.bridge.leaky";
                  return Effect.succeed({
                    status: 500,
                    body: encoder.encode(
                      JSON.stringify({
                        transport: isBridge ? "bridge" : "sdk",
                        requestId: reqId,
                        key,
                        verdict: "failed",
                        code: "UnauthorizedCommit",
                        detail: failureMsg,
                        ranOn: { key: doc, fence },
                        ...(isBridge
                          ? {}
                          : {
                              opReceipt: {
                                requestId: reqId,
                                key,
                                pid: 9001,
                                processStartUtc: nowIso,
                                verdict: "failed",
                              },
                            }),
                        touched: rawUnauthorized,
                      }),
                    ),
                  });
                },
              }),
            );
            const liveLayer = hostCoreLayer().pipe(
              Layer.provideMerge(Layer.mergeAll(createInMemoryTestLayer().layer, transportLayer)),
            );
            const liveCtx = yield* Layer.build(liveLayer);
            const fleet = Context.get(liveCtx, RevitFleet);
            const dispatchedSdk = yield* fleet.dispatch({
              requestId: "live-wire-unauth-sdk",
              intentSha: sha256Hex("live-wire-unauth-sdk"),
              sessionId,
              key: "test.read.leaky",
              body: {},
              target: { key: doc, fence },
              via: null,
            });
            expect(dispatchedSdk.outcome.kind).toBe("failed");
            if (dispatchedSdk.outcome.kind === "failed") {
              expect(dispatchedSdk.outcome.touched).toBeUndefined();
            }
            const dispatchedBridge = yield* fleet.dispatch({
              requestId: "live-wire-unauth-bridge",
              intentSha: sha256Hex("live-wire-unauth-bridge"),
              sessionId,
              key: "test.bridge.leaky",
              body: {},
              target: { key: doc, fence },
              via: null,
            });
            expect(dispatchedBridge.outcome.kind).toBe("failed");
            if (dispatchedBridge.outcome.kind === "failed") {
              expect(dispatchedBridge.outcome.touched).toBeUndefined();
              expect(dispatchedBridge.outcome.bridgeReply).toBe("invalid-touched");
            }
          }),
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            closeSharedPeDb(dbPath);
            rmSync(root, { recursive: true, force: true });
          }),
        ),
      );
    }),
);
