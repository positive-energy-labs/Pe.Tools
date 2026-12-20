import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { documentKeySchema, feedDep, type DocumentBasisRef } from "@pe/host-contracts/agent";
import {
  ActionJournal,
  AuthorityDb,
  BlobStore,
  HeavyReadCache,
  hostCoreLayer,
  RequestIdentity,
  SPACE_OBSERVATION_SCHEMA,
  SpaceObservations,
  sha256Hex,
  spaceObservationsLayer,
  writer,
  type Command,
  type VerifiedSpaceObservation,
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
import { Context, Deferred, Effect, Exit, Fiber, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { expect, test } from "vite-plus/test";
import { desktopAuthorityDbLayer } from "../src/local/authority-db.ts";
import { desktopBlobStoreLayer } from "../src/local/blob-store.ts";
import { desktopCacheDbLayer } from "../src/local/cache-db.ts";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { feedResponse } from "../src/feed.ts";
import { HostFacts } from "../src/host-facts.ts";
import { actionDrainer } from "../src/receipt-export.ts";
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
