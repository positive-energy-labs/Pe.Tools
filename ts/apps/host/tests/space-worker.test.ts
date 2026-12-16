import { spawn, type ChildProcess } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { documentKeySchema, type DocumentBasisRef } from "@pe/host-contracts/agent";
import {
  SPACE_OBSERVATION_SCHEMA,
  SpaceObservations,
  sha256Hex,
  spaceObservationsLayer,
  type SpaceCapture,
} from "@pe/host-core";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";
import { linkedCatalog } from "@pe/product-catalog/catalog";
import { Context, Effect, Layer, Option } from "effect";
import { expect, test } from "vite-plus/test";
import { desktopAuthorityDbLayer } from "../src/local/authority-db.ts";
import { desktopBlobStoreLayer } from "../src/local/blob-store.ts";
import { SpaceWorker, spaceWorkerLayer } from "../src/space-worker.ts";
import {
  SPACE_WORKER_EXPERIMENT_ENV,
  isSpaceWorkerExperimentEnabled,
  type PrimaryChangeCheck,
  type SpaceAcquisitionFingerprint,
  type SpaceLinkFingerprint,
  type SpaceWorkerPorts,
} from "../src/space-worker-correspondence.ts";
import { effectTest, settle } from "./effect-test.ts";

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] as const;
const IFC_LINK = "a3643175-9ff5-4f73-baca-db291ec038b8-00906e89";
const primaryKey = documentKeySchema.parse("file:project:chadds-primary.rvt");
const workerKey = documentKeySchema.parse("draft:project:chadds-worker-scratch.rvt");
const linkKey = documentKeySchema.parse("file:link:chadds-ifc.rvt");

const primaryBasis: DocumentBasisRef = {
  key: primaryKey,
  source: primaryKey,
  fence: { incarnationId: "inc-primary", openId: "open-primary", keyEpoch: 0 },
  revision: 7,
};
const workerBasis: DocumentBasisRef = {
  key: workerKey,
  source: workerKey,
  fence: { incarnationId: "inc-worker", openId: "open-worker", keyEpoch: 0 },
  revision: 0,
};
const linkBasis: DocumentBasisRef = {
  key: linkKey,
  source: linkKey,
  fence: { incarnationId: "inc-worker", openId: "open-link", keyEpoch: 0 },
  revision: 1,
};

const wallMesh = new TextEncoder().encode("worker-wall-mesh-bytes");
const ifcMesh = new TextEncoder().encode("worker-ifc-mesh-bytes");
const scenePsc1 = new Uint8Array([0x50, 0x53, 0x43, 0x31, 0, 0, 0, 0]);

const makeCapture = (
  host: DocumentBasisRef,
  observedAt = "2026-12-16T12:00:00.000Z",
): SpaceCapture => ({
  manifest: {
    schema: SPACE_OBSERVATION_SCHEMA,
    inputSchema: "pe.space-snapshot/1",
    ruleVersion: "space-replay/1",
    observedAt,
    host,
    sources: [
      {
        placement: { hostDocumentKey: host.key, linkUniqueId: null },
        basis: host,
        availability: "loaded",
        toHost: [...IDENTITY],
        openWorksets: "",
      },
      {
        placement: { hostDocumentKey: host.key, linkUniqueId: IFC_LINK },
        basis: linkBasis,
        availability: "loaded",
        toHost: [...IDENTITY],
        openWorksets: "",
      },
    ],
    regions: [
      {
        hostDocumentKey: host.key,
        fence: host.fence,
        revision: host.revision,
        reach: { min: [0, 0, 0], max: [100, 100, 50] },
        rules: { categories: ["Ducts", "Generic Models"] },
        omissions: [],
      },
    ],
    chunks: [
      {
        sha256: sha256Hex(wallMesh),
        sizeBytes: wallMesh.byteLength,
        sourceDocumentKey: host.key,
        uniqueId: "host-wall-1",
        versionGuid: "11111111-1111-1111-1111-111111111111",
        representation: "native-mesh",
      },
      {
        sha256: sha256Hex(ifcMesh),
        sizeBytes: ifcMesh.byteLength,
        sourceDocumentKey: linkKey,
        uniqueId: "ifc-el-1",
        versionGuid: "22222222-2222-2222-2222-222222222222",
        representation: "native-mesh",
      },
    ],
    scene: { sha256: sha256Hex(scenePsc1), sizeBytes: scenePsc1.byteLength },
    replay: {
      schemaVersion: 1,
      observedAt,
      ruleVersion: "space-replay/1",
      region: { hostDocumentKey: host.key, fence: host.fence, revision: host.revision },
      chunks: [wallMesh, ifcMesh].map((b) => ({ sha256: sha256Hex(b), byteLength: b.byteLength })),
    },
  },
  chunks: [wallMesh, ifcMesh],
  scene: scenePsc1,
});

const defaultLink = (overrides: Partial<SpaceLinkFingerprint> = {}): SpaceLinkFingerprint => ({
  linkUniqueId: IFC_LINK,
  state: "loaded",
  linkDocumentVersionGuid: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
  toHost: [...IDENTITY],
  openWorksets: "",
  elementsFingerprintSha256: sha256Hex("ifc-elements-v1"),
  ...overrides,
});

const makeFingerprint = (
  basis: DocumentBasisRef,
  copyPath: string | null,
  overrides: Partial<SpaceAcquisitionFingerprint> = {},
): SpaceAcquisitionFingerprint => ({
  basis,
  documentVersionGuid: "99999999-9999-9999-9999-999999999999",
  elementsFingerprintSha256: sha256Hex("host+link-elements-v1"),
  elementCount: 2,
  links: [defaultLink()],
  openWorksets: "",
  isModified: false,
  isModelInCloud: false,
  isWorkshared: false,
  revitVersion: 2025,
  copyPath,
  ...overrides,
});

const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const withRealStore = <A, E>(
  ports: SpaceWorkerPorts,
  body: (ctx: Context.Context<SpaceWorker | SpaceObservations>) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const root = mkdtempSync(join(tmpdir(), "pe-space-worker-"));
    const base = Layer.mergeAll(
      desktopAuthorityDbLayer(join(root, "pe.db"), { walCheckpointInterval: null }),
      desktopBlobStoreLayer(root),
    );
    const obsLayer = spaceObservationsLayer.pipe(Layer.provideMerge(base));
    const full = spaceWorkerLayer(ports).pipe(Layer.provideMerge(obsLayer));
    return yield* Effect.scoped(Effect.flatMap(Layer.build(full), body)).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          closeSharedPeDb(join(root, "pe.db"));
          rmSync(root, { recursive: true, force: true });
        }),
      ),
    );
  });

const makeRealScratch = (baseDir: string) => async () => {
  await mkdir(baseDir, { recursive: true });
  const folder = await mkdtemp(join(baseDir, "scratch-"));
  return {
    copy: async (sourcePath: string, workerId: string) => {
      const target = join(folder, `${workerId}.rvt`);
      await copyFile(sourcePath, target);
      return target;
    },
    remove: () => rm(folder, { recursive: true, force: true }),
  };
};

const withScratch = <A, E>(
  prefix: string,
  body: (scratchRoot: string, modelFile: string) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const scratchRoot = mkdtempSync(join(tmpdir(), prefix));
    const modelFile = join(scratchRoot, "chadds.rvt");
    return yield* Effect.promise(() => writeFile(modelFile, "saved-model-bytes")).pipe(
      Effect.andThen(() => body(scratchRoot, modelFile)),
      Effect.ensuring(Effect.sync(() => rmSync(scratchRoot, { recursive: true, force: true }))),
    );
  });

const makeHarnessPorts = (
  scratchRoot: string,
  overrides: Partial<SpaceWorkerPorts> = {},
): { ports: SpaceWorkerPorts; sdkCalls: string[][] } => {
  const sdkCalls: string[][] = [];
  const ports: SpaceWorkerPorts = {
    enabled: true,
    sdk: <T>(args: string[]) =>
      Effect.sync(() => {
        sdkCalls.push(args);
        if (args[0] === "session" && args[1] === "start") {
          return {
            phase: "ready",
            session: { case: "controlled-active", process: { pid: 42424 } },
          } as T;
        }
        if (args[0] === "doc" && args[1] === "open") {
          return { document: { openId: "open-worker" } } as T;
        }
        if (args[0] === "session" && args[1] === "list") {
          return { sessions: [] } as T;
        }
        return { ok: true } as T;
      }),
    workerLaunch: { snapshot: true },
    scratch: makeRealScratch(scratchRoot),
    workerDocument: (sdkSessionId, openId) =>
      Effect.succeed({
        sessionId: sdkSessionId,
        openId,
        pid: 42424,
        key: workerBasis.key,
        fence: workerBasis.fence,
      }),
    readWorkerFingerprint: () => Effect.succeed(makeFingerprint(workerBasis, null)),
    checkPrimaryChangesSince: (primary) =>
      Effect.succeed<PrimaryChangeCheck>({
        complete: true,
        intersectingChange: false,
        copyBasis: primary.basis,
        currentBasis: primary.basis,
      }),
    acquireItem: () =>
      Effect.succeed({
        capture: makeCapture(workerBasis),
        acquiredUniqueIds: ["host-wall-1", "ifc-el-1"],
        work: { extractedElements: 2, nativeMilliseconds: 12 },
      }),
    sampleProcessMemoryBytes: () => Effect.succeed(512 * 1024 * 1024),
    waitProcessGone: () => Effect.void,
    attachTimeoutMs: 2_000,
    attachPollMs: 10,
    ...overrides,
  };
  return { ports, sdkCalls };
};

effectTest(
  "experiment switch is off by default, starts no worker, and stays absent from product catalog discovery",
  () =>
    Effect.gen(function* () {
      expect(isSpaceWorkerExperimentEnabled({})).toBe(false);
      expect(isSpaceWorkerExperimentEnabled({ [SPACE_WORKER_EXPERIMENT_ENV]: "0" })).toBe(false);
      expect(isSpaceWorkerExperimentEnabled({ [SPACE_WORKER_EXPERIMENT_ENV]: "1" })).toBe(true);
      expect(isSpaceWorkerExperimentEnabled({ [SPACE_WORKER_EXPERIMENT_ENV]: "true" })).toBe(true);

      // Absent from product discovery / operation catalog.
      const catalogKeys = [...linkedCatalog().entries.keys()];
      expect(catalogKeys.some((key) => key.includes("space-worker"))).toBe(false);

      yield* withScratch("pe-sw-off-", (scratchRoot, modelFile) => {
        const { ports, sdkCalls } = makeHarnessPorts(scratchRoot, { enabled: false });
        return withRealStore(ports, (ctx) =>
          Effect.gen(function* () {
            const worker = Context.get(ctx, SpaceWorker);
            const store = Context.get(ctx, SpaceObservations);
            expect(worker.enabled).toBe(false);
            const result = yield* worker.acquire({
              primary: makeFingerprint(primaryBasis, modelFile),
              items: [{ id: "slice-1", scope: { bounds: [0, 0, 0, 10, 10, 10] } }],
            });
            expect(result.status).toBe("disabled");
            expect(result.published).toEqual([]);
            expect(sdkCalls).toEqual([]);
            expect(yield* store.listForDocument(workerBasis.key)).toEqual([]);
          }),
        );
      });
    }),
);

effectTest(
  "matching correspondence publishes through real SpaceObservations with worker's own basis and records all phase measurements",
  () =>
    Effect.gen(function* () {
      yield* withScratch("pe-sw-match-", (scratchRoot, modelFile) => {
        const memorySamples = [2_400_000_000, 1_100_000_000];
        const { ports, sdkCalls } = makeHarnessPorts(scratchRoot, {
          sampleProcessMemoryBytes: () => Effect.sync(() => memorySamples.shift() ?? 0),
        });
        return withRealStore(ports, (ctx) =>
          Effect.gen(function* () {
            const worker = Context.get(ctx, SpaceWorker);
            const store = Context.get(ctx, SpaceObservations);
            const result = yield* worker.acquire({
              primary: makeFingerprint(primaryBasis, modelFile),
              items: [{ id: "dense-ifc-reach", scope: { bounds: [0, 0, 0, 100, 100, 50] } }],
              primarySceneMemory: {
                startPrivateBytes: 1_000_000_000,
                peakPrivateBytes: 1_200_000_000,
                endPrivateBytes: 1_050_000_000,
                managedBytes: 250_000_000,
              },
            });

            expect(result.status).toBe("published");
            expect(result.correspondence?.kind).toBe("match");
            expect(result.correspondence?.primaryBasis).toEqual(primaryBasis);
            expect(result.correspondence?.workerBasis).toEqual(workerBasis);
            expect(result.published).toHaveLength(1);
            const pub = result.published[0]!;
            expect(pub.standing).toBe("current");
            expect(pub.workerBasis).toEqual(workerBasis);
            expect(pub.primaryCopyBasis).toEqual(primaryBasis);

            // Real SQLite + BlobStore readback proves worker's own SDK basis was stored.
            const verified = Option.getOrThrow(
              yield* store.readVerifiedObservation(pub.observationId),
            );
            expect(verified.kind).toBe("verified");
            expect(verified.record.host).toEqual(workerBasis);
            expect(verified.record.standing).toBe("current");
            expect((yield* store.getByBasis(workerBasis)).map((r) => r.observationId)).toEqual([
              pub.observationId,
            ]);
            expect(yield* store.getByBasis(primaryBasis)).toEqual([]);

            // SDK lifecycle verbs: plan -> start -> doc open -> doc close -> session stop.
            const verbs = sdkCalls.map((a) => `${a[0]} ${a[1]}`);
            expect(verbs).toEqual([
              "session start",
              "session start",
              "doc open",
              "doc close",
              "session stop",
            ]);
            expect(sdkCalls[0]).toContain("--plan");
            expect(sdkCalls[2]).toContain("--window");
            expect(sdkCalls[2]).toContain("headless");
            expect(sdkCalls[2]).toContain("--links");
            expect(sdkCalls[2]).toContain("allow");

            // All phase measurements recorded separately.
            const m = result.measurements;
            expect(m.workerStartupMs).toBeGreaterThanOrEqual(0);
            expect(m.copyMs).toBeGreaterThanOrEqual(0);
            expect(m.detachedOpenMs).toBeGreaterThanOrEqual(0);
            expect(m.copyAndOpenMs).toBe((m.copyMs ?? 0) + (m.detachedOpenMs ?? 0));
            expect(m.bridgeAttachMs).toBeGreaterThanOrEqual(0);
            expect(m.revisionCheckMs).toBeGreaterThanOrEqual(0);
            expect(m.linkCheckMs).toBeGreaterThanOrEqual(0);
            expect(m.changesSinceCheckMs).toBeGreaterThanOrEqual(0);
            expect(m.items).toHaveLength(1);
            expect(m.workerDocCloseMs).toBeGreaterThanOrEqual(0);
            expect(m.workerProcessStopMs).toBeGreaterThanOrEqual(0);
            expect(m.memory.workerBeforeCloseBytes).toBe(2_400_000_000);
            expect(m.memory.workerAfterDocCloseBytes).toBe(1_100_000_000);
            expect(m.memory.workerAfterStopBytes).toBe(0);
          }),
        );
      });
    }),
);

effectTest(
  "primary changed during worker run produces a dated gap and never publishes as current",
  () =>
    Effect.gen(function* () {
      yield* withScratch("pe-sw-edited-", (scratchRoot, modelFile) => {
        const { ports } = makeHarnessPorts(scratchRoot, {
          checkPrimaryChangesSince: (primary) =>
            Effect.succeed<PrimaryChangeCheck>({
              complete: true,
              intersectingChange: true,
              copyBasis: primary.basis,
              currentBasis: { ...primary.basis, revision: primary.basis.revision + 1 },
              intersectingElementIds: [90123],
              reason: "Primary element 90123 modified during worker run.",
            }),
        });
        return withRealStore(ports, (ctx) =>
          Effect.gen(function* () {
            const worker = Context.get(ctx, SpaceWorker);
            const store = Context.get(ctx, SpaceObservations);
            const result = yield* worker.acquire({
              primary: makeFingerprint(primaryBasis, modelFile),
              items: [{ id: "slice-1", scope: {} }],
            });
            expect(result.status).toBe("gap");
            expect(result.correspondence?.kind).toBe("gap");
            if (result.correspondence?.kind === "gap") {
              expect(result.correspondence.code).toBe("primary-changed-since-copy");
              expect(result.correspondence.evaluatedAt).toMatch(/Z$/);
            }
            expect(result.published).toEqual([]);
            expect(yield* store.listForDocument(workerBasis.key)).toEqual([]);
          }),
        );
      });
    }),
);

effectTest(
  "refuses unsaved or cloud primaries before starting any worker, and turns link/basis drift into dated gaps",
  () =>
    Effect.gen(function* () {
      yield* withScratch("pe-sw-refuse-", (scratchRoot, modelFile) =>
        Effect.gen(function* () {
          const checkCase = (
            overrides: Partial<SpaceWorkerPorts>,
            primaryOverrides: Partial<SpaceAcquisitionFingerprint>,
            expectedStatus: "refused" | "gap",
            expectedCode: string,
            expectedLinks: readonly string[] = [],
          ) => {
            const { ports, sdkCalls } = makeHarnessPorts(scratchRoot, overrides);
            return withRealStore(ports, (ctx) =>
              Effect.gen(function* () {
                const res = yield* Context.get(ctx, SpaceWorker).acquire({
                  primary: makeFingerprint(primaryBasis, modelFile, primaryOverrides),
                  items: [{ id: "s1", scope: {} }],
                });
                const store = Context.get(ctx, SpaceObservations);
                expect(res.status).toBe(expectedStatus);
                expect(res.correspondence?.kind).toBe("gap");
                if (res.correspondence?.kind === "gap") {
                  expect(res.correspondence.code).toBe(expectedCode);
                  expect(res.correspondence.mismatchedLinkUniqueIds).toEqual(expectedLinks);
                }
                expect(res.published).toEqual([]);
                expect(yield* store.listForDocument(workerBasis.key)).toEqual([]);
                expect(yield* store.listForDocument(primaryBasis.key)).toEqual([]);
                return sdkCalls;
              }),
            );
          };

          // 1. Unsaved primary (IsModified) and cloud primary refused with zero SDK calls.
          expect(
            yield* checkCase({}, { isModified: true }, "refused", "primary-refused-unsaved"),
          ).toEqual([]);
          expect(
            yield* checkCase({}, { isModelInCloud: true }, "refused", "primary-refused-cloud"),
          ).toEqual([]);
          // 2. Link unloaded in worker -> link-state-mismatch dated gap, never published.
          yield* checkCase(
            {
              readWorkerFingerprint: () =>
                Effect.succeed(
                  makeFingerprint(workerBasis, null, {
                    links: [defaultLink({ state: "unloaded", linkDocumentVersionGuid: null })],
                  }),
                ),
            },
            {},
            "gap",
            "link-state-mismatch",
            [IFC_LINK],
          );
          // 3. Spoofed worker capture carrying primary basis -> refused before publish.
          yield* checkCase(
            {
              acquireItem: () =>
                Effect.succeed({
                  capture: makeCapture(primaryBasis),
                  acquiredUniqueIds: ["host-wall-1"],
                }),
            },
            {},
            "gap",
            "worker-basis-spoofed",
          );
        }),
      );
    }),
);

test("cancellation mid-backlog terminates a real child process and measures cancel-to-gone until the PID actually exits", () =>
  settle(
    Effect.gen(function* () {
      yield* withScratch("pe-sw-cancel-", (scratchRoot, modelFile) => {
        const spawned: { proc: ChildProcess | null } = { proc: null };
        const spawnRealWorker = (): Promise<ChildProcess> =>
          new Promise((resolveReady, rejectReady) => {
            // Delays exit by 90 ms after SIGTERM so cancel-to-gone proves we waited for actual OS exit.
            const proc = spawn(
              process.execPath,
              [
                "-e",
                "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 90)); process.stdout.write('READY\\n'); setInterval(() => {}, 1000);",
              ],
              { stdio: ["ignore", "pipe", "ignore"] },
            );
            proc.once("error", rejectReady);
            proc.stdout!.once("data", () => resolveReady(proc));
          });

        const controller = new AbortController();
        const { ports } = makeHarnessPorts(scratchRoot, {
          // Use the real defaultWaitProcessGone (omit waitProcessGone override).
          waitProcessGone: undefined,
          sdk: <T>(args: string[]) =>
            Effect.tryPromise({
              try: async () => {
                if (args[0] === "session" && args[1] === "start" && !args.includes("--plan")) {
                  spawned.proc = await spawnRealWorker();
                  return {
                    phase: "ready",
                    session: { case: "controlled-active", process: { pid: spawned.proc.pid! } },
                  } as T;
                }
                if (args[0] === "session" && args[1] === "stop") {
                  if (spawned.proc?.pid) {
                    try {
                      process.kill(spawned.proc.pid, "SIGTERM");
                    } catch {
                      // already gone
                    }
                  }
                  return { stopped: true } as T;
                }
                if (args[0] === "doc" && args[1] === "open")
                  return { document: { openId: "open-worker" } } as T;
                if (args[0] === "session" && args[1] === "list") {
                  const alive =
                    spawned.proc?.pid != null &&
                    spawned.proc.exitCode === null &&
                    spawned.proc.signalCode === null;
                  return {
                    sessions: alive
                      ? [{ case: "controlled-active", process: { pid: spawned.proc!.pid } }]
                      : [],
                  } as T;
                }
                return { ok: true } as T;
              },
              catch: (e) => (e instanceof Error ? e : new Error(String(e))),
            }),
          workerDocument: (sdkSessionId, openId) =>
            Effect.succeed({
              sessionId: sdkSessionId,
              openId,
              pid: spawned.proc?.pid ?? null,
              key: workerBasis.key,
              fence: workerBasis.fence,
            }),
          acquireItem: (_target, _item, signal) =>
            Effect.tryPromise({
              try: () =>
                new Promise<never>((_resolve, reject) => {
                  const timer = setTimeout(() => controller.abort(), 30);
                  signal.addEventListener(
                    "abort",
                    () => {
                      clearTimeout(timer);
                      reject(new Error("aborted"));
                    },
                    { once: true },
                  );
                }),
              catch: (e) => (e instanceof Error ? e : new Error(String(e))),
            }),
        });

        return withRealStore(ports, (ctx) =>
          Effect.gen(function* () {
            const worker = Context.get(ctx, SpaceWorker);
            const store = Context.get(ctx, SpaceObservations);
            const result = yield* worker.acquire({
              primary: makeFingerprint(primaryBasis, modelFile),
              items: [{ id: "long-inflight-item", scope: {} }],
              signal: controller.signal,
            });
            expect(result.status).toBe("cancelled");
            expect(result.published).toEqual([]);
            expect(yield* store.listForDocument(workerBasis.key)).toEqual([]);
            expect(spawned.proc?.pid).toBeTypeOf("number");
            expect(isPidAlive(spawned.proc!.pid!)).toBe(false);
            // Cancel-to-gone must reflect the ~90 ms actual exit delay, not an instant flag flip.
            expect(result.measurements.cancelToGoneMs).toBeGreaterThanOrEqual(70);
          }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (
                spawned.proc &&
                spawned.proc.exitCode === null &&
                spawned.proc.signalCode === null
              )
                spawned.proc.kill("SIGKILL");
            }),
          ),
        );
      });
    }),
  ));
