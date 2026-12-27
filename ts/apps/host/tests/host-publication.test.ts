import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  actionReceiptSchema,
  actionStatusSchema,
  normalizePersistedReceipt,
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
import { closeSharedPeDb, openPeDb, sharedPeDb, peDbSchema } from "@pe/host-internal/sqlite";
import { eq } from "drizzle-orm";
import { Context, Deferred, Effect, Exit, Fiber, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { expect, test } from "vite-plus/test";
import { desktopAuthorityDbLayer } from "../src/local/authority-db.ts";
import { desktopBlobStoreLayer } from "../src/local/blob-store.ts";
import { desktopCacheDbLayer } from "../src/local/cache-db.ts";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { feedResponse } from "../src/feed.ts";
import { HostFacts, persistedReceiptSchema } from "../src/host-facts.ts";
import { actionSubscriber } from "../src/receipt-export.ts";
import { projectShellTimeline } from "../src/reads/shell-timeline.ts";
import { buildRuns } from "../src/runs.ts";
import { bootHost, DOC_KEY, DOC_FENCE, SESSION_ID, jsonReply } from "./action-host.ts";
import { wrote as wroteRecord } from "./write-record.ts";
import { effectTest, settle } from "./effect-test.ts";

test("the tail delivers startup commits in order, bounds replay and closes streams after final flush", async () => {
  const root = mkdtempSync(join(tmpdir(), "pe-facts-"));
  const db = openPeDb(join(root, "pe.db"));
  const facts = new HostFacts(() => db, Date.now, undefined, {
    page: 2,
    retainFacts: 3,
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
    expect(facts.floor).toBe(4);
    await facts.appendAll([read("seven"), read("eight")]);
    await facts.flush();
    expect(facts.floor).toBe(6);
    const gap = connect(0);
    const replay = connect(5);
    const slow = connect(8);
    await facts.appendAll([read("x".repeat(4 * 1024 * 1024))]);
    await facts.flush();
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

test("high-volume reading churn does not evict action receipts while receipts remain bounded on their own budget", async () => {
  const root = mkdtempSync(join(tmpdir(), "pe-facts-receipts-"));
  const db = openPeDb(join(root, "pe.db"));
  const facts = new HostFacts(() => db, Date.now, undefined, {
    page: 5,
    retainFacts: 10,
  });
  const read = (key: string) => ({ kind: "reading", key, dep: feedDep.shell }) as const;
  const insertActionReceipt = (id: string) =>
    db.transaction("seed-action-receipt", (tx) =>
      tx
        .insert(peDbSchema.hostFact)
        .values({
          kind: "receipt",
          runRef: null,
          payloadJson: JSON.stringify({
            id,
            receipt: {
              id,
              key: "settings.tiers.write",
              caller: { kind: "human", via: "cli" },
              target: { kind: "host" },
              input: {},
              startedAt,
              basis: null,
              effects: [],
              consumes: [],
              prepared: { state: "unprepared" },
              recovery: [],
              retirements: "none",
              state: "succeeded",
              result: true,
              steps: [],
            },
          }),
          createdMs: Date.now(),
        })
        .run(),
    );
  const keptId = crypto.randomUUID();
  try {
    insertActionReceipt(keptId);
    db.transaction("seed-reading-churn", (tx) =>
      tx
        .insert(peDbSchema.hostFact)
        .values(
          Array.from({ length: 20 }, (_, i) => ({
            kind: "reading",
            payloadJson: JSON.stringify(read(`churn-${i}`)),
            createdMs: Date.now(),
          })),
        )
        .run(),
    );

    const beforeFlush = facts.read(0);
    expect(beforeFlush.gap).toBe(true);
    expect(
      beforeFlush.entries.filter(
        (entry) => entry.event.kind === "receipt" && entry.event.receipt.id === keptId,
      ),
    ).toHaveLength(1);
    expect(beforeFlush.entries.filter((entry) => entry.event.kind === "reading")).toHaveLength(10);

    facts.publish();
    await facts.flush();

    const afterChurn = db.db.select().from(peDbSchema.hostFact).all();
    const receiptsAfterChurn = afterChurn.filter((r) => r.kind === "receipt");
    const readingsAfterChurn = afterChurn.filter((r) => r.kind === "reading");
    expect(receiptsAfterChurn).toHaveLength(1);
    expect(readingsAfterChurn.length).toBeLessThanOrEqual(10);

    const readAfterChurn = facts.read(0);
    expect(
      readAfterChurn.entries.filter(
        (entry) => entry.event.kind === "receipt" && entry.event.receipt.id === keptId,
      ),
    ).toHaveLength(1);
    expect(
      facts.read(0, ({ event }) => event.kind === "receipt").entries.map((e) => e.event),
    ).toMatchObject([{ kind: "receipt", receipt: { id: keptId } }]);

    for (let i = 0; i < 12; i++) insertActionReceipt(crypto.randomUUID());
    facts.publish();
    await facts.flush();

    const receiptsAfterBudget = db.db
      .select()
      .from(peDbSchema.hostFact)
      .all()
      .filter((r) => r.kind === "receipt");
    expect(receiptsAfterBudget.length).toBeLessThanOrEqual(10);
    expect(facts.read(0, ({ event }) => event.kind === "receipt").entries).toHaveLength(10);
  } finally {
    await facts.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

effectTest("export follows only new recognized settlements on the journal feed", () =>
  Effect.gen(function* () {
    const root = mkdtempSync(join(tmpdir(), "pe-actions-"));
    const path = join(root, "pe.db");
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        closeSharedPeDb(path);
        rmSync(root, { recursive: true, force: true });
      }),
    );
    const ctx = yield* Layer.build(
      hostCoreLayer().pipe(
        Layer.provideMerge(
          Layer.mergeAll(createInMemoryTestLayer().layer, desktopAuthorityDbLayer(path)),
        ),
      ),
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
    const facts = new HostFacts(() => sharedPeDb(path), Date.now);
    const events: Record<string, unknown>[] = [];
    facts.subscribe(
      actionSubscriber(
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
      ),
    );
    yield* run("unknown", "test.unknown");
    const id = crypto.randomUUID();
    yield* run(id);
    yield* Effect.promise(() => facts.flush());
    yield* Effect.promise(() => facts.close());
    const kv = yield* db.read((tx) => tx.select().from(peDbSchema.kv).all());
    expect(kv.some((row) => row.ns === "opaque")).toBe(false);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op: "host.ops.catalog",
      outcome: "succeeded",
      action_id: id,
      request_id: id,
    });
  }),
);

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
          expect(yield* store.getByBasis(hostBasis(8))).toEqual([]);
          expect(yield* store.getByBasis(hostBasis(7, reopened))).toEqual([]);
          expect(yield* store.getByBasis({ ...hostBasis(7), source: linkKey })).toEqual([]);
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
          const older = yield* store.publish(captureOf(7, "2026-12-16T10:00:00.000Z"));
          expect(newer.record.basisId).not.toBe(older.record.basisId);
          expect(
            (yield* store.getByBasis(hostBasis(9, reopened))).map((r) => r.observationId),
          ).toEqual([newer.record.observationId]);
          expect(
            (yield* store.getByBasisId(older.record.basisId)).map((r) => r.observationId),
          ).toEqual([older.record.observationId]);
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
      yield* lifetime(
        root,
        (ctx) =>
          Effect.gen(function* () {
            const store = Context.get(ctx, SpaceObservations);
            const cache = Context.get(ctx, HeavyReadCache);
            id = (yield* store.publish(captureOf(7, "2026-12-16T10:00:00.000Z"))).record
              .observationId;
            yield* cache.put(sceneKey, bytesCacheCodec, scenePsc1);
            expect(existsSync(poolPath(sceneSha))).toBe(true);
            expect(existsSync(authorityPath(root, sceneSha))).toBe(true);
            yield* TestClock.adjust("1 second");
            yield* cache.put(
              cacheKey(HEAVY_READ_KINDS.spaceScene, "doc:space-host", "filler"),
              bytesCacheCodec,
              filler,
            );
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
          yield* cache.put(sceneKey, bytesCacheCodec, scenePsc1);
          yield* cache.invalidateScope("doc:space-host");
          expect(existsSync(poolPath(sceneSha))).toBe(true);
          expect((yield* cache.reclaim).blobs).toBeGreaterThanOrEqual(1);
          expect(existsSync(poolPath(sceneSha))).toBe(false);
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

const oldWrite = {
  kind: "unauthorized",
  transactions: ["Stray Edit"],
  added: 2,
  modified: 1,
  deleted: 0,
};
const unnamed = (total: number) => ({ elements: [], total, unknown: total });
const wrote = touchedSchema.parse({
  kind: "wrote",
  record: {
    added: unnamed(2),
    modified: unnamed(1),
    deleted: unnamed(0),
    transactions: ["Stray Edit"],
    kept: true,
    summary: "An earlier build recorded this write as counts only.",
    gap: true,
    failures: [],
    overlapped: false,
  },
});
const startedAt = "2026-12-21T14:55:00.000Z";
const failure = { state: "failed", error: "The read committed Stray Edit.", status: 500 } as const;

test("live SDK and bridge responses reject the retired write tag", async () => {
  const host = await bootHost({
    exchange: (_, request) => {
      const { key, requestId } = JSON.parse(request.body!);
      return jsonReply(
        {
          transport: key,
          requestId,
          key,
          verdict: "failed",
          code: "UnauthorizedCommit",
          detail: failure.error,
          ranOn: { key: DOC_KEY, fence: DOC_FENCE },
          ...(key === "sdk" && {
            opReceipt: {
              requestId,
              key,
              pid: process.pid,
              processStartUtc: startedAt,
              verdict: "failed",
            },
          }),
          touched: oldWrite,
        },
        500,
      );
    },
  });
  try {
    for (const key of ["sdk", "bridge"]) {
      const { outcome } = await settle(
        host.fleet.dispatch({
          requestId: crypto.randomUUID(),
          intentSha: sha256Hex(key),
          sessionId: SESSION_ID,
          key,
          body: {},
          target: { key: DOC_KEY, fence: DOC_FENCE },
          via: null,
        }),
      );
      expect(outcome.kind).toBe("failed");
      if (outcome.kind === "failed") {
        expect(outcome.touched).toBeUndefined();
        if (key === "bridge") expect(outcome.bridgeReply).toBe("invalid-touched");
      }
    }
  } finally {
    await host.close();
  }
});

effectTest(
  "reopened actions preserve old writes and script results without rewriting history or granting a basis",
  () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "pe-reopen-"));
      const path = join(root, "pe.db");
      const human = {
        requestId: crypto.randomUUID(),
        caller: { kind: "human", via: "local" },
        readOnly: false,
      } as const;
      const target = {
        kind: "document",
        key: hostKey,
        fence: opening,
        session: SESSION_ID,
      } as const;
      const command: Command<null, null> = {
        key: "test.read",
        bind: () =>
          Effect.succeed({ target, prepared: null, claims: [], footprint: [], consumes: [] }),
        run: () => Effect.succeed({ result: { sized: true } }),
      };
      const id = crypto.randomUUID();
      const intentSha = sha256Hex(id);
      const started = {
        id,
        key: command.key,
        caller: human.caller,
        target,
        input: {},
        startedAt,
        basis: null,
        effects: [],
        consumes: [],
        prepared: { state: "unprepared" },
        recovery: [],
        retirements: "none",
        state: "running",
        steps: [],
      };
      const preflight = {
        id: "preflight",
        key: "test.preflight",
        kind: "native",
        transport: "bridge",
        input: {},
        state: "succeeded",
        result: { ok: true },
        touched: { kind: "none" },
        bridgeReply: "touched",
      };
      const sdk = {
        ...started,
        ...failure,
        steps: [
          preflight,
          {
            id: "sdk",
            kind: "native",
            key: command.key,
            input: {},
            transport: "sdk",
            ...failure,
            touched: oldWrite,
            opReceipt: {
              requestId: "sdk",
              key: command.key,
              pid: 4242,
              processStartUtc: startedAt,
              verdict: "failed",
            },
          },
        ],
      };
      const bridgeStep = {
        id: "bridge",
        key: "test.bridge",
        kind: "native",
        transport: "bridge",
        input: {},
        bridgeReply: "touched",
        ...failure,
        touched: oldWrite,
      };
      const bridge = {
        ...started,
        id: crypto.randomUUID(),
        key: bridgeStep.key,
        ...failure,
        caller: { kind: "pea", context: "ctx", thread: "thread" },
        steps: [bridgeStep],
      };
      const success = {
        ...started,
        id: crypto.randomUUID(),
        state: "succeeded" as const,
        result: { healed: 2 },
        steps: [{ ...preflight, id: "normal", touched: { ...oldWrite, kind: "wrote" } }],
      };
      const script = {
        ...started,
        id: crypto.randomUUID(),
        key: "scripting.execute",
        state: "succeeded" as const,
        result: {
          status: "Succeeded",
          held: "Saving this project is the person's to do.",
          heldDetails: {
            origin: { threadId: "thread", runId: "turn" },
            documents: [{ act: "synchronize", documentKey: hostKey }],
          },
        },
      };
      const liveId = crypto.randomUUID();
      const { hostFact, command: commands } = peDbSchema;
      const stored = () => {
        const db = openPeDb(path);
        try {
          return {
            commands: db.db
              .select({ id: commands.id, json: commands.receiptJson })
              .from(commands)
              .all(),
            facts: db.db
              .select({ seq: hostFact.seq, json: hostFact.payloadJson })
              .from(hostFact)
              .all(),
          };
        } finally {
          db.close();
        }
      };
      const execute = (actionId: string) =>
        Effect.gen(function* () {
          const journal = yield* ActionJournal;
          return yield* journal.execute(command, null, yield* writer(human), {
            id: actionId,
            intentSha,
            wait: true,
          });
        });
      const journalLifetime = <A, E, R>(body: Effect.Effect<A, E, R>) =>
        body.pipe(
          Effect.provide(
            hostCoreLayer().pipe(
              Layer.provideMerge(
                Layer.mergeAll(createInMemoryTestLayer().layer, desktopAuthorityDbLayer(path)),
              ),
            ),
          ),
          Effect.provideService(RequestIdentity, human),
          Effect.provide(FeedDepsNoopLayer),
          Effect.ensuring(Effect.sync(() => closeSharedPeDb(path))),
        );
      try {
        yield* journalLifetime(
          Effect.gen(function* () {
            const db = yield* AuthorityDb;
            yield* db.tx("prior receipts", (tx) => {
              let createdMs = Date.parse(startedAt);
              for (const row of [sdk, bridge, success, script]) {
                const versions = row === sdk ? [started, row] : [row];
                const seqs = versions.map(
                  (receipt) =>
                    tx
                      .insert(hostFact)
                      .values({
                        kind: "receipt",
                        createdMs: createdMs++,
                        payloadJson: JSON.stringify({
                          id: row.id,
                          deps: [feedDep.receipts(hostKey)],
                          receipt,
                        }),
                      })
                      .returning({ seq: hostFact.seq })
                      .get().seq,
                );
                tx.insert(commands)
                  .values({
                    id: row.id,
                    receiptId: row.id,
                    key: row.key,
                    intentSha,
                    revision: versions.length,
                    firstSeq: seqs[0]!,
                    state: row.state,
                    receiptJson: JSON.stringify(row),
                    createdMs,
                    updatedMs: createdMs,
                    dispatchedMs: createdMs,
                  })
                  .run();
              }
            });
            expect((yield* execute(liveId)).state).toBe("succeeded");
          }),
        );
        const disk = stored();
        expect(JSON.parse(disk.commands.find((c) => c.id === liveId)!.json)).not.toHaveProperty(
          "basis",
        );
        yield* journalLifetime(
          Effect.gen(function* () {
            const journal = yield* ActionJournal;
            const rows = actionReceiptSchema
              .array()
              .parse(yield* journal.read({ document: hostKey }));
            expect(actionStatusSchema.array().parse(rows)).toHaveLength(5);
            const find = (key: string) => rows.find((r) => r.id === key);
            expect(find(id)).toMatchObject({
              ...failure,
              steps: [{ touched: { kind: "none" } }, { touched: wrote }],
            });
            expect(find(bridge.id)).toMatchObject({ ...failure, steps: [{ touched: wrote }] });
            expect(find(success.id)).not.toHaveProperty("basis");
            expect(find(success.id)).toMatchObject({
              result: success.result,
              steps: [{ touched: wrote }],
            });
            expect(find(script.id)).toMatchObject({ result: script.result });
            expect(find(liveId)).toMatchObject({
              state: "succeeded" as const,
              result: { sized: true },
            });
            expect(find(liveId)).not.toHaveProperty("basis");
            expect(actionReceiptSchema.array().parse(yield* journal.read({ id }))).toEqual([
              find(id),
            ]);
            expect(actionReceiptSchema.parse(yield* execute(id))).toEqual(find(id));
          }),
        );
        const db = openPeDb(path);
        const facts = new HostFacts(() => db, Date.now);
        yield* Effect.promise(async () => {
          try {
            const { gap, entries } = facts.read(0);
            expect(gap).toBe(false);
            const latest = new Map<string, { revision: number; action: ActionReceipt }>();
            for (const { event } of entries) {
              if (event.kind !== "receipt" || event.receipt.body.kind !== "action") continue;
              const action = event.receipt.body.value;
              latest.set(action.id, { revision: event.receipt.revision, action });
            }
            expect(latest.get(script.id)?.action).toMatchObject({ result: script.result });
            const stream = feedResponse(facts, new Request("http://pe/feed?after=0"));
            await facts.close();
            const text = await stream.text();
            for (const key of [id, bridge.id, success.id, script.id, liveId])
              expect(text).toContain(key);
            expect(text).not.toContain('"unauthorized"');
            const events = projectShellTimeline(hostKey, [], entries).events;
            expect(events.map((e) => [e.source.id, e.kind])).toEqual(
              expect.arrayContaining([
                [id, "run-start"],
                [id, "run-failed"],
                [bridge.id, "run-failed"],
                [success.id, "run-succeeded"],
                [script.id, "run-succeeded"],
                [liveId, "run-succeeded"],
              ]),
            );
            const restore = actionReceiptSchema.parse(
              normalizePersistedReceipt({
                ...bridge,
                id: crypto.randomUUID(),
                steps: [
                  {
                    ...bridgeStep,
                    id: "restore",
                    touched: {
                      kind: "restoreFailed",
                      views: [
                        { view: { documentKey: hostKey, uniqueId: "v1", id: 1 }, left: ["crop"] },
                      ],
                    },
                  },
                ],
              }),
            );
            const warning = {
              definition: "7d0e6d0a-3c56-4f0e-9d6b-0b1f1f7b2a10",
              severity: "Warning",
              message: "Highlighted walls overlap.",
              elements: [{ id: 5, uniqueId: "u-5" }],
              fate: "Dismissed" as const,
              resolution: null,
            };
            const warned = actionReceiptSchema.parse(
              normalizePersistedReceipt({
                ...success,
                id: crypto.randomUUID(),
                steps: success.steps.map((step) => ({
                  ...step,
                  id: "warned",
                  touched: wroteRecord(
                    ["Move walls"],
                    { modified: [5] },
                    { failures: [warning, { ...warning, message: "Second." }] },
                  ),
                })),
              }),
            );
            const cards = buildRuns(
              {
                receipts: [
                  ...latest.values(),
                  { revision: 1, action: restore },
                  { revision: 1, action: warned },
                ],
                works: [],
                machine: null,
              },
              Date.now(),
            );
            for (const key of ["native:sdk", "native:bridge"])
              expect(cards.find((c) => c.key === key)).toMatchObject({
                group: "failed",
                verb: "wrote",
                detail: JSON.stringify(wrote),
              });
            expect(cards.find((c) => c.key === "action:" + id)).toMatchObject({
              group: "failed",
              verb: "failed",
            });
            expect(
              cards.some((c) => c.key === "native:normal" || c.key === "action:" + success.id),
            ).toBe(false);
            expect(cards.find((c) => c.key === "native:warned")).toMatchObject({
              group: "unread",
              verb: "warned",
              says: "Revit raised 2 warnings on this write: Highlighted walls overlap.",
              detail: expect.stringContaining("Warning, Dismissed: Second."),
            });
            expect(cards.every((c) => !("basis" in c))).toBe(true);
            expect(cards.some((c) => c.verb === "restoreFailed")).toBe(true);
          } finally {
            await facts.close();
            db.close();
          }
        });
        expect(stored()).toEqual(disk);
        const grant = { thread: "thread", lifetime: { key: hostKey, fence: opening } };
        for (const basis of [
          { kind: "grant", ...grant, headRevision: 1 },
          { kind: "full-access", ...grant },
          { kind: "human" },
        ])
          expect(actionReceiptSchema.safeParse({ ...success, basis }).success).toBe(false);
        expect(
          actionReceiptSchema.safeParse({
            ...success,
            refusal: {
              kind: "held",
              act: "synchronize",
              message: "Held",
              identity: { documentKey: hostKey, origin: null },
            },
          }).success,
        ).toBe(false);
        expect(actionReceiptSchema.safeParse(sdk).success).toBe(false);
        for (const touched of [
          oldWrite,
          { ...oldWrite, extra: true },
          { ...oldWrite, added: -1 },
        ]) {
          const value = { ...bridge, steps: [{ ...bridgeStep, touched }] };
          const envelope = {
            schema: 1,
            id: bridge.id,
            revision: 1,
            at: startedAt,
            stamp: null,
            join: { requestId: bridge.id },
            body: { kind: "action", value },
          };
          expect(persistedReceiptSchema.safeParse(envelope).success).toBe(false);
          expect(actionReceiptSchema.safeParse(normalizePersistedReceipt(value)).success).toBe(
            touched === oldWrite,
          );
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }),
);
