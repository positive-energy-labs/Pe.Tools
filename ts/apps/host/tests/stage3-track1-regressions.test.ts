import { DOCUMENT_IDENTITY_AUTHORITY } from "@pe/host-contracts/contracts";
import { documentKeySchema } from "@pe/host-contracts/agent";
import {
  SSE_EVENT_TYPES,
  type DocsSaveInput,
  type DocsOpenInput,
  type DocsReloadInput,
  type SseEventEnvelope,
} from "@pe/host-contracts/pe-revit-contract";
import {
  ActionJournal,
  BlobStore,
  RevitFleet,
  RunRegistry,
  writer,
  type RequestIdentityValue,
} from "@pe/host-core";
import { revitFleetLayer } from "@pe/host-core/fleet";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { closeAllSharedPeDbs } from "@pe/host-internal/sqlite";
import { Context, Effect, Exit, Layer, Option, Queue, Scope } from "effect";
import { TestClock } from "effect/testing";
import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import {
  createInMemoryTestLayer,
  makeOpEnvelope,
  makeSseEvent,
  makeTrackedDoc,
} from "../../../packages/host-core/tests/in-memory-layer.ts";
import { openModel, openRevit } from "../../../tests/isolated-home/fake-sdk.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { desktopHostLayer } from "../src/compose.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { instancesExecutors } from "../src/instances-actions.ts";
import { makeRevitOperatorStep } from "../src/local/contributions.ts";
import {
  desktopRevitTransportLayer,
  PE_TOOLS_PRODUCT_ID,
  RevitOperatorClient,
  type RevitOperatorService,
} from "../src/local/revit-transport.ts";
import { MachineOwner, type AttachmentRead, type MachineSources } from "../src/machine.ts";
import { effectTest, settle } from "./effect-test.ts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

const REVIT = { id: "sdk-t1", pid: 4242, processStartUtc: "2026-12-24T09:00:00.000Z" };
const PROJECT_GUID = "11111111-2222-3333-4444-555555555555";
const MODEL_GUID = "66666666-7777-8888-9999-000000000000";

async function bootOperatorHost(
  operator: RevitOperatorService,
  attachments: () => readonly AttachmentRead[] = () => [],
) {
  const dir = mkdtempSync(join(tmpdir(), "pe-t1-reg-"));
  const baseConfig = resolveDesktopHostConfig();
  const config = { ...baseConfig, revitState: { kind: "machine" as const } };
  const none = () => Effect.succeed([]);
  const machine = MachineOwner.layer(
    {
      host: () => Effect.succeed({} as never),
      peers: none,
      sessions: none,
      documents: none,
      holdings: none,
      attachments: () => Effect.sync(attachments),
      years: none,
      update: {
        current: () => ({}) as never,
        refresh: async () => ({}) as never,
        observe: () => () => {},
      } as never,
    } satisfies MachineSources,
    { periodMs: 600_000 },
  );
  const scope = Scope.makeUnsafe();
  cleanup.push(async () => {
    await settle(Scope.close(scope, Exit.void));
    closeAllSharedPeDbs();
    rmSync(dir, { recursive: true, force: true });
  });
  const baseLayer = desktopHostLayer(config, {
    ports: {
      authorityDb: { path: join(dir, "pe.db"), walCheckpointInterval: null },
      cacheDb: { path: join(dir, "cache.db") },
      blobs: { rootDir: join(dir, "blobs") },
      revitOperatorLayer: Layer.succeed(RevitOperatorClient, operator),
      revitTransport: { pollInterval: "60 seconds" },
      contributions: {
        steps: [
          makeRevitOperatorStep(operator, {
            verifyDocumentFence: () => Effect.void,
          }),
        ],
      },
    },
  });
  const ctx = await settle(
    Layer.build(Layer.mergeAll(baseLayer, machine)).pipe(Scope.provide(scope)),
  );
  const journal = Context.get(ctx, ActionJournal);
  const identity: RequestIdentityValue = {
    requestId: randomUUID(),
    caller: { kind: "human", via: "local" },
    readOnly: false,
  };
  const by = await settle(
    writer(identity).pipe(Effect.provideService(RunRegistry, Context.get(ctx, RunRegistry))),
  );
  const commands = instancesExecutors({ config, operator, peaWork: join(dir, "pea-work") });
  return {
    dir,
    run: (key: string, input: object) =>
      settle(
        journal
          .execute(commands[key]!, input, by, { wait: true })
          .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
      ),
  };
}

describe("Stage 3.1 Track 1 regressions (Astra #1-#10 + Neon custody)", () => {
  test("Astra #1: instances.save maps release='none' to relinquishAll:false and release='all' to relinquishAll:true", async () => {
    const doc = openModel({
      key: "file:111111111111111111111111",
      title: "Hospital.rvt",
      openIncarnationId: "inc-save",
      openSequence: 1,
      revisionSequence: 5,
      isWorkshared: true,
    });
    const sessionRow = openRevit(REVIT, [doc], { pipeName: "pipe-save", custody: "operator" });
    const savedInputs: DocsSaveInput[] = [];
    const pipe = {
      listDocs: async () => ({ documents: [doc] }),
      ping: async () => ({
        ok: true,
        agentId: "a",
        productId: PE_TOOLS_PRODUCT_ID,
        apiThreadLatencyMs: 1,
        timestampUtc: REVIT.processStartUtc,
      }),
      watchEvents: async function* (opts?: { signal?: AbortSignal }) {
        await new Promise<void>((r) =>
          opts?.signal?.addEventListener("abort", () => r(), { once: true }),
        );
      },
      saveDocument: async (input: DocsSaveInput) => {
        savedInputs.push(input);
        return {
          documentKeyId: input.documentKeyId,
          mode: input.mode,
          saved: true,
          synchronized: true,
          document: doc,
        };
      },
    };
    const operator = {
      listSessions: async () => [sessionRow],
      forPipe: () => pipe,
    } as unknown as RevitOperatorService;
    const attachment: AttachmentRead = {
      session: REVIT.id,
      pid: REVIT.pid,
      processStartUtcUnixMs: Date.parse(REVIT.processStartUtc),
      documentIdentity: DOCUMENT_IDENTITY_AUTHORITY,
      documents: [
        {
          key: documentKeySchema.parse(doc.key.id),
          openId: "1",
          fence: { incarnationId: "inc-save", openId: "1", keyEpoch: 0 },
        },
      ],
    } as unknown as AttachmentRead;
    const host = await bootOperatorHost(operator, () => [attachment]);
    const docAct = {
      key: documentKeySchema.parse(doc.key.id),
      fence: { incarnationId: "inc-save", openId: "1", keyEpoch: 0 },
    };
    const baseInput = {
      session: {
        selection: { id: REVIT.id },
        process: {
          pid: REVIT.pid,
          processStartUtc: REVIT.processStartUtc,
          executable: "Revit.exe",
        },
      },
      document: docAct,
      to: { kind: "central" as const },
    };

    const rNone = await host.run("instances.save", { ...baseInput, release: "none" });
    expect(rNone.state).toBe("succeeded");
    const rAll = await host.run("instances.save", { ...baseInput, release: "all" });
    expect(rAll.state).toBe("succeeded");

    expect(savedInputs).toHaveLength(2);
    expect(savedInputs[0]?.relinquishAll).toBe(false);
    expect(savedInputs[1]?.relinquishAll).toBe(true);
    expect(savedInputs[0]?.expectedFence).toEqual({ ...doc.fence, keyEpoch: 0 });
  });

  test("Astra #4: instances.open reload forwards observed SDK OpenFence revisionSequence directly", async () => {
    const doc = openModel({
      key: "file:222222222222222222222222",
      title: "Reloadable.rvt",
      openIncarnationId: "inc-reload",
      openSequence: 3,
      revisionSequence: 7,
      isWorkshared: true,
    });
    const sessionRow = openRevit(REVIT, [doc], {
      pipeName: "pipe-reload",
      shape: "userWithAddins",
    });
    const reloadInputs: DocsReloadInput[] = [];
    const pipe = {
      listDocs: async () => ({ documents: [doc] }),
      ping: async () => ({
        ok: true,
        agentId: "a",
        productId: PE_TOOLS_PRODUCT_ID,
        apiThreadLatencyMs: 1,
        timestampUtc: REVIT.processStartUtc,
      }),
      watchEvents: async function* (opts?: { signal?: AbortSignal }) {
        await new Promise<void>((r) =>
          opts?.signal?.addEventListener("abort", () => r(), { once: true }),
        );
      },
      reloadDocument: async (input: DocsReloadInput) => {
        reloadInputs.push(input);
        return {
          documentKeyId: input.documentKeyId,
          reloaded: true,
          strategy: "reload-latest",
          document: doc,
        };
      },
    };
    const operator = {
      listSessions: async () => [sessionRow],
      forPipe: () => pipe,
    } as unknown as RevitOperatorService;
    const attachment: AttachmentRead = {
      session: REVIT.id,
      pid: REVIT.pid,
      processStartUtcUnixMs: Date.parse(REVIT.processStartUtc),
      documentIdentity: DOCUMENT_IDENTITY_AUTHORITY,
      documents: [
        {
          key: documentKeySchema.parse(doc.key.id),
          openId: "3",
          fence: { incarnationId: "inc-reload", openId: "3", keyEpoch: 0 },
        },
      ],
    } as unknown as AttachmentRead;
    const host = await bootOperatorHost(operator, () => [attachment]);
    const reloadTarget = {
      key: documentKeySchema.parse(doc.key.id),
      fence: { incarnationId: "inc-reload", openId: "3", keyEpoch: 0 },
    };
    const receipt = await host.run("instances.open", {
      source: doc.key.id,
      into: { session: { id: REVIT.id } },
      copy: false,
      reload: reloadTarget,
    });
    expect(receipt.state).toBe("succeeded");
    expect(reloadInputs).toHaveLength(1);
    expect(reloadInputs[0]?.expectedFence).toEqual({
      documentKeyId: doc.key.id,
      openIncarnationId: "inc-reload",
      openSequence: 3,
      revisionSequence: 7,
      keyEpoch: 0,
    });
  });

  effectTest(
    "Astra #5: quiet Revit keeps fleet connection identity stable via ping, rotating only on verified loss or resync.required",
    () =>
      Effect.gen(function* () {
        const obs = openRevit(REVIT, [], { pipeName: "pipe-quiet" });
        const doc = makeTrackedDoc({
          key: "file:333333333333333333333333",
          openIncarnationId: "inc-quiet",
          openSequence: 1,
          revisionSequence: 2,
          title: "Quiet.rvt",
          isActive: true,
        });
        const eventQueue = yield* Queue.unbounded<SseEventEnvelope>();
        let pingOk = true;
        let pings = 0;
        const pipe = {
          listDocs: async () => ({ documents: [doc] }),
          ping: async () => {
            pings++;
            if (!pingOk) throw new Error("pipe lost");
            return {
              ok: true,
              agentId: "a",
              productId: PE_TOOLS_PRODUCT_ID,
              apiThreadLatencyMs: 1,
              timestampUtc: REVIT.processStartUtc,
            };
          },
          watchEvents: async function* (opts?: { signal?: AbortSignal }) {
            while (!opts?.signal?.aborted) {
              const ev = await settle(Queue.take(eventQueue));
              yield ev;
            }
          },
        };
        const operator = {
          listSessions: async () => [obs],
          forPipe: () => pipe,
        } as unknown as RevitOperatorService;

        const mem = createInMemoryTestLayer();
        const transport = desktopRevitTransportLayer({
          pollInterval: "60 seconds",
          eventsSilenceTimeout: "150 millis",
        }).pipe(Layer.provide(Layer.succeed(RevitOperatorClient, operator)));
        const fleetLayer = revitFleetLayer.pipe(
          Layer.provideMerge(Layer.mergeAll(mem.layer, transport)),
        );
        const ctx = yield* Layer.build(fleetLayer);
        const fleet = Context.get(ctx, RevitFleet);

        for (let i = 0; i < 20; i++) {
          if ((yield* fleet.roster).documents.length === 1) break;
          yield* Effect.yieldNow;
        }
        const initialConn = (yield* fleet.roster).documents[0]?.connection;
        expect(initialConn).toBeTruthy();

        yield* TestClock.adjust("150 millis");
        for (let i = 0; i < 10; i++) yield* Effect.yieldNow;
        expect(pings).toBeGreaterThanOrEqual(1);
        expect((yield* fleet.roster).documents[0]?.connection).toBe(initialConn);

        yield* Queue.offer(
          eventQueue,
          makeSseEvent(5, SSE_EVENT_TYPES.resyncRequired, {
            oldestCursor: 5,
            latestCursor: 5,
            reason: "buffer-overflow",
          }),
        );
        for (let i = 0; i < 20; i++) {
          if ((yield* fleet.roster).documents[0]?.connection !== initialConn) break;
          yield* Effect.yieldNow;
        }
        const afterResync = (yield* fleet.roster).documents[0]?.connection;
        expect(afterResync).toBeTruthy();
        expect(afterResync).not.toBe(initialConn);

        pingOk = false;
        yield* TestClock.adjust("150 millis");
        for (let i = 0; i < 20; i++) {
          if ((yield* fleet.roster).complete === false) break;
          yield* Effect.yieldNow;
        }
        expect((yield* fleet.roster).complete).toBe(false);
      }),
  );

  effectTest(
    "Astra #6: opState recovers committed durable claim via reconcileClaim over stdio after Revit exits without redispatching",
    () =>
      Effect.gen(function* () {
        let invokeCount = 0;
        let reconcileCount = 0;
        const operator = {
          listSessions: async () => [],
          forPipe: () => ({
            invokeOp: async () => {
              invokeCount++;
              throw new Error("should not invoke");
            },
            getOp: async () => {
              throw new Error("pipe gone");
            },
          }),
          reconcileClaim: async (productId: string, requestId: string) => {
            reconcileCount++;
            expect(productId).toBe(PE_TOOLS_PRODUCT_ID);
            return makeOpEnvelope({
              requestId,
              opName: "ducts.apply",
              verdict: "committed",
              effectKnowledge: "confirmed",
              result: { applied: 3 },
            });
          },
        } as unknown as RevitOperatorService;

        const mem = createInMemoryTestLayer();
        const transport = desktopRevitTransportLayer({
          pollInterval: "60 seconds",
        }).pipe(Layer.provide(Layer.succeed(RevitOperatorClient, operator)));
        const fleetLayer = revitFleetLayer.pipe(
          Layer.provideMerge(Layer.mergeAll(mem.layer, transport)),
        );
        const ctx = yield* Layer.build(fleetLayer);
        const fleet = Context.get(ctx, RevitFleet);
        const blobs = Context.get(ctx, BlobStore);

        const recovered = yield* fleet.opState("exited-session", "req-durable-1");
        expect(reconcileCount).toBe(1);
        expect(invokeCount).toBe(0);
        expect(recovered.outcome).toEqual({ kind: "succeeded", result: { applied: 3 } });
        expect(recovered.evidence).not.toBeNull();
        expect(Option.isSome(yield* blobs.get(recovered.evidence!.sha256))).toBe(true);
      }),
  );

  test("Astra #9: recent cloud document resolves through typed listCloudRecent into cloudProjectGuid/cloudModelGuid/cloudRegion", async () => {
    const sessionRow = openRevit(REVIT, [], { pipeName: "pipe-cloud", shape: "userWithAddins" });
    const openedInputs: DocsOpenInput[] = [];
    const pipe = {
      listDocs: async () => ({ documents: [] }),
      ping: async () => ({
        ok: true,
        agentId: "a",
        productId: PE_TOOLS_PRODUCT_ID,
        apiThreadLatencyMs: 1,
        timestampUtc: REVIT.processStartUtc,
      }),
      watchEvents: async function* (opts?: { signal?: AbortSignal }) {
        await new Promise<void>((r) =>
          opts?.signal?.addEventListener("abort", () => r(), { once: true }),
        );
      },
      listCloudRecent: async () => ({
        entries: [
          {
            revitMajorYear: 2026,
            region: "EMEA",
            projectGuid: PROJECT_GUID,
            modelGuid: MODEL_GUID,
            localPath: "C:\\Cache\\Tower.rvt",
          },
        ],
      }),
      openDocument: async (input: DocsOpenInput) => {
        openedInputs.push(input);
        return openModel({
          title: "Tower",
          isCloud: true,
          cloudRegion: "EMEA",
          cloudProjectGuid: PROJECT_GUID,
          cloudModelGuid: MODEL_GUID,
        });
      },
    };
    const operator = {
      listSessions: async () => [sessionRow],
      forPipe: () => pipe,
    } as unknown as RevitOperatorService;
    const host = await bootOperatorHost(operator);
    const receipt = await host.run("instances.open", {
      source: "recent:Tower",
      into: { session: { id: REVIT.id } },
      copy: false,
      unsynced: "keep",
    });
    expect(receipt.state).toBe("succeeded");
    expect(openedInputs).toHaveLength(1);
    expect(openedInputs[0]).toMatchObject({
      cloudRegion: "EMEA",
      cloudProjectGuid: PROJECT_GUID,
      cloudModelGuid: MODEL_GUID,
      unsyncedPolicy: "keep",
    });
    expect(openedInputs[0]?.path).toBeUndefined();
  });

  test("Stage 3.1b: recent:<title> prefers CloudDocEntry.title even when localPath is a GUID .rvt", async () => {
    const sessionRow = openRevit(REVIT, [], {
      pipeName: "pipe-cloud-guid",
      shape: "userWithAddins",
    });
    const openedInputs: DocsOpenInput[] = [];
    const pipe = {
      listDocs: async () => ({ documents: [] }),
      ping: async () => ({
        ok: true,
        agentId: "a",
        productId: PE_TOOLS_PRODUCT_ID,
        apiThreadLatencyMs: 1,
        timestampUtc: REVIT.processStartUtc,
      }),
      watchEvents: async function* (opts?: { signal?: AbortSignal }) {
        await new Promise<void>((r) =>
          opts?.signal?.addEventListener("abort", () => r(), { once: true }),
        );
      },
      listCloudRecent: async () => ({
        entries: [
          {
            revitMajorYear: 2026,
            region: "US",
            projectGuid: PROJECT_GUID,
            modelGuid: MODEL_GUID,
            localPath: `C:\\Cache\\CollaborationCache\\${MODEL_GUID}.rvt`,
            title: "Hospital MEP",
          },
        ],
      }),
      openDocument: async (input: DocsOpenInput) => {
        openedInputs.push(input);
        return openModel({
          title: "Hospital MEP",
          isCloud: true,
          cloudRegion: "US",
          cloudProjectGuid: PROJECT_GUID,
          cloudModelGuid: MODEL_GUID,
        });
      },
    };
    const operator = {
      listSessions: async () => [sessionRow],
      forPipe: () => pipe,
    } as unknown as RevitOperatorService;
    const host = await bootOperatorHost(operator);
    const receipt = await host.run("instances.open", {
      source: "recent:Hospital MEP",
      into: { session: { id: REVIT.id } },
      copy: false,
      unsynced: "keep",
    });
    expect(receipt.state).toBe("succeeded");
    expect(openedInputs).toHaveLength(1);
    expect(openedInputs[0]).toMatchObject({
      cloudRegion: "US",
      cloudProjectGuid: PROJECT_GUID,
      cloudModelGuid: MODEL_GUID,
      unsyncedPolicy: "keep",
    });
    expect(openedInputs[0]?.path).toBeUndefined();
  });

  test("Astra #10: failed or interrupted session.stop never records success unless confirmedDead or verified dead", async () => {
    let verifyAlive = true;
    const operator = {
      stopSession: async (input: { launchId: string }) => {
        if (input.launchId === "not-dead") {
          return {
            launchId: input.launchId,
            processStop: {
              wasAlive: true,
              exitedCleanly: false,
              killed: false,
              confirmedDead: false,
            },
            shutdownRequestedProducts: [],
            reconciledClaimCount: 0,
            startupDirectoryRetired: false,
            journalPath: "j.txt",
            unsavedPolicy: "discard",
            seatReleased: false,
          };
        }
        throw new Error("stdio interrupted");
      },
      verifyProcess: async (req: { pid: number }) => ({
        pid: req.pid,
        alive: verifyAlive,
        matched: verifyAlive,
        liveness: verifyAlive ? "alive" : "exited",
      }),
    } as unknown as RevitOperatorService;
    const step = makeRevitOperatorStep(operator);

    const notDead = await settle(
      step.dispatch({
        requestId: "stop-1",
        key: "instances.stop",
        input: { rpc: "session.stop", params: { launchId: "not-dead" } },
      }),
    );
    expect(notDead.kind).toBe("failed");

    verifyAlive = true;
    const interruptedStillAlive = await settle(
      step.dispatch({
        requestId: "stop-2",
        key: "instances.stop",
        input: {
          rpc: "session.stop",
          params: { launchId: "interrupted" },
          expectedProcess: { pid: 4242, startTimeUtcTicks: "639000000000000000" },
        },
      }),
    );
    expect(interruptedStillAlive.kind).toBe("failed");

    verifyAlive = false;
    const reconciledDead = await settle(step.opState("stop-2"));
    expect(reconciledDead.kind).toBe("succeeded");
  });

  test("Neon custody regression: implicit original open on isolated controlled session is refused", async () => {
    const sessionRow = openRevit(REVIT, [], {
      pipeName: "pipe-iso",
      shape: "isolated",
      custody: "controlled",
    });
    const pipe = {
      listDocs: async () => ({ documents: [] }),
      ping: async () => ({
        ok: true,
        agentId: "a",
        productId: PE_TOOLS_PRODUCT_ID,
        apiThreadLatencyMs: 1,
        timestampUtc: REVIT.processStartUtc,
      }),
      watchEvents: async function* (opts?: { signal?: AbortSignal }) {
        await new Promise<void>((r) =>
          opts?.signal?.addEventListener("abort", () => r(), { once: true }),
        );
      },
    };
    const operator = {
      listSessions: async () => [sessionRow],
      forPipe: () => pipe,
    } as unknown as RevitOperatorService;
    const host = await bootOperatorHost(operator);
    const localFile = join(host.dir, "Model.rvt");
    writeFileSync(localFile, "data");
    await expect(
      host.run("instances.plan-open", {
        source: localFile,
        into: { session: { id: REVIT.id } },
      }),
    ).rejects.toThrow(/Choose copy:false to open the original here/);
  });
});
