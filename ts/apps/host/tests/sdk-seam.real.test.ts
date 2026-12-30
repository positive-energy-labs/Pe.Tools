import { NodeHttpServer } from "@effect/platform-node";
import {
  capabilityRecentSchema,
  documentBasisSchema,
  planWaits,
  type Machine,
} from "@pe/host-contracts/agent";
import { HOST_RUNTIME_SERVICE_HEADER, productPathNames } from "@pe/host-contracts/contracts";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import {
  BlobStore,
  HostConfig,
  RequestIdentity,
  RevitFleet,
  RevitTransport,
  type AuthorityDb,
  type Sha256,
} from "@pe/host-core";
import {
  buildExpectedFence,
  buildOpRequestEnvelope,
  classifyOpEnvelope,
  revitFleetLayer,
} from "@pe/host-core/fleet";
import { closeSharedPeDb, sharedPeDb } from "@pe/host-internal/sqlite";
import { RevitAgentClient, RevitAgentRpcError } from "@positive-energy/revit-client/client";
import { ERROR_CODES, type OpEnvelope } from "@positive-energy/revit-client/protocol";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Context, Deferred, Effect, Exit, Fiber, Layer, Option, Scope, Stream } from "effect";
import { HttpRouter } from "effect/http";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import {
  DesktopHostConfig,
  resolveDesktopHostConfig,
  type DesktopHostConfigValue,
} from "../src/desktop-config.ts";
import { gatewayExecutor } from "../src/gateway-actions.ts";
import { docSummaryToAct } from "../src/instances-actions.ts";
import { HostFacts } from "../src/host-facts.ts";
import { startHostStopGuard } from "../src/host-lifecycle.ts";
import { makeRevitOperatorStep } from "../src/local/contributions.ts";
import {
  desktopRevitTransportLayer,
  PE_TOOLS_PRODUCT_ID,
  RevitOperatorClient,
  ticksToUnixMs,
  type RevitOperatorService,
} from "../src/local/revit-transport.ts";
import { machineSources, MachineOwner, sessionMayBeLive } from "../src/machine.ts";
import { nativeReceiptsRoute } from "../src/native-receipts-route.ts";
import { createReceiptExport, ReceiptExport } from "../src/receipt-export.ts";
import { RevitObservations } from "../src/revit-observations.ts";
import { cloudDocEntryToCapabilityRecent, makeSdkReadings } from "../src/session-route.ts";
import {
  createInstalledUpdateReader,
  UpdateReader,
  updateRoutes,
  type UpdateFact,
} from "../src/update-route.ts";
import { pictureCaptures, settle } from "./effect-test.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const LOOPBACK_CSPROJ = resolve(
  REPO_ROOT,
  "dotnet/Pe.Revit.LoopbackHost/Pe.Revit.LoopbackHost.csproj",
);
const LOOPBACK_DLL = resolve(
  REPO_ROOT,
  "dotnet/Pe.Revit.LoopbackHost/bin/Debug.R25/net10.0/Pe.Revit.LoopbackHost.dll",
);

interface LoopbackReady {
  readonly ready: boolean;
  readonly pipeName: string;
  readonly launchId: string;
  readonly agentId: string;
  readonly custody: string;
  readonly pid: number;
  readonly processStartUtcTicks: number;
  readonly createdAtUtc: string;
  readonly docKey: string;
  readonly openIncarnationId: string;
  readonly stateRoot: string;
}

interface LoopbackInstance {
  readonly child: ChildProcess;
  readonly info: LoopbackReady;
  readonly stop: () => Promise<void>;
}

const LOOPBACK_PROGRAM_CS = resolve(REPO_ROOT, "dotnet/Pe.Revit.LoopbackHost/Program.cs");
const GLOBAL_JSON = resolve(REPO_ROOT, "global.json");

function ensureLoopbackBuilt(): void {
  if (existsSync(LOOPBACK_DLL)) {
    const dllMtime = statSync(LOOPBACK_DLL).mtimeMs;
    const latestSrcMtime = Math.max(
      statSync(LOOPBACK_PROGRAM_CS).mtimeMs,
      statSync(LOOPBACK_CSPROJ).mtimeMs,
      statSync(GLOBAL_JSON).mtimeMs,
    );
    if (dllMtime >= latestSrcMtime) return;
  }
  const built = spawnSync(
    "python",
    [
      resolve(REPO_ROOT, "tools/workstation.py"),
      "with-sdk-source",
      "--",
      "dotnet",
      "build",
      LOOPBACK_CSPROJ,
      "-c",
      "Debug.R25",
      "-v:q",
      "-nologo",
    ],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );
  if (built.status !== 0 || !existsSync(LOOPBACK_DLL)) {
    throw new Error(`Failed building Pe.Revit.LoopbackHost: ${built.stdout}\n${built.stderr}`);
  }
}

async function startLoopback(options: {
  readonly stateRoot: string;
  readonly launchId: string;
  readonly pipeName: string;
  readonly custody?: "operator" | "user-owned";
  readonly buildStamp?: string;
}): Promise<LoopbackInstance> {
  const child = spawn(
    "dotnet",
    [
      LOOPBACK_DLL,
      "--state-root",
      options.stateRoot,
      "--launch-id",
      options.launchId,
      "--pipe-name",
      options.pipeName,
      "--custody",
      options.custody ?? "operator",
      "--build-stamp",
      options.buildStamp ?? "loopback-seam",
    ],
    { cwd: REPO_ROOT, stdio: ["pipe", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const rl = createInterface({ input: child.stdout! });
  const info = await new Promise<LoopbackReady>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => {
      rejectReady(new Error(`LoopbackHost startup timed out. stderr=${stderr}`));
    }, 15_000);
    rl.once("line", (line) => {
      clearTimeout(timer);
      try {
        resolveReady(JSON.parse(line) as LoopbackReady);
      } catch (err) {
        rejectReady(new Error(`Invalid ready line '${line}': ${String(err)}; stderr=${stderr}`));
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`LoopbackHost exited early (${code}). stderr=${stderr}`));
    });
  });
  const stop = async () => {
    rl.close();
    if (child.exitCode !== null) return;
    child.stdin?.end();
    await new Promise<void>((done) => {
      const killTimer = setTimeout(() => {
        child.kill("SIGKILL");
        done();
      }, 3_000);
      child.once("exit", () => {
        clearTimeout(killTimer);
        done();
      });
    });
  };
  return { child, info, stop };
}

async function invokeRawEnvelope(
  client: RevitAgentClient,
  pipeName: string,
  request: Parameters<RevitAgentClient["invokeOp"]>[0],
): Promise<OpEnvelope> {
  try {
    return await client.forPipe(pipeName, PE_TOOLS_PRODUCT_ID).invokeOp(request);
  } catch (err) {
    if (err instanceof RevitAgentRpcError && err.opEnvelope) {
      return err.opEnvelope;
    }
    throw err;
  }
}

async function queryStopPipe(pipePath: string): Promise<string> {
  return await new Promise<string>((resolveLine, rejectLine) => {
    const sock = createConnection(pipePath);
    let data = "";
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      data += chunk;
    });
    sock.on("end", () => resolveLine(data.trim()));
    sock.on("error", rejectLine);
  });
}

describe("real-pipe SDK seam suite (Pe.Revit.LoopbackHost <-> pe-revit serve --stdio <-> @pe/host)", () => {
  let tmpRoot = "";
  let operatorHost: LoopbackInstance;
  let userOwnedHost: LoopbackInstance;
  let operatorClient: RevitAgentClient;

  beforeAll(async () => {
    ensureLoopbackBuilt();
    tmpRoot = mkdtempSync(join(tmpdir(), "pe-real-seam-"));
    const stateRoot = join(tmpRoot, "sdk-state");
    mkdirSync(stateRoot, { recursive: true });
    operatorHost = await startLoopback({
      stateRoot,
      launchId: "l-seam-operator",
      pipeName: `pe_seam_op_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      custody: "operator",
      buildStamp: "seam-build-1",
    });
    userOwnedHost = await startLoopback({
      stateRoot,
      launchId: "l-seam-user",
      pipeName: `pe_seam_usr_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      custody: "user-owned",
      buildStamp: "seam-build-1",
    });
    operatorClient = new RevitAgentClient({
      cliBinary: "dotnet",
      cliPrefixArgs: ["tool", "run", "pe-revit", "--"],
      expectedProductId: PE_TOOLS_PRODUCT_ID,
      stateRoot,
      defaultTimeoutMs: 15_000,
    });
  }, 120_000);

  afterAll(async () => {
    await operatorClient?.close().catch(() => {});
    await operatorHost?.stop().catch(() => {});
    await userOwnedHost?.stop().catch(() => {});
    if (tmpRoot) {
      try {
        rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {}
    }
  });

  test("1. mutating op without expectedFence is refused pre-effect with FENCE_REQUIRED", async () => {
    const reqId = randomUUID();
    const pipe = operatorClient.forPipe(operatorHost.info.pipeName, PE_TOOLS_PRODUCT_ID);
    let caught: unknown;
    try {
      const env = await pipe.invokeOp({
        requestId: reqId,
        opName: "revit.apply.parameter-values",
        input: { edits: [] },
        expectedFence: null,
      });
      expect(env.verdict).toBe("rejected");
      expect(env.error?.code).toBe(ERROR_CODES.FENCE_REQUIRED);
      const classified = classifyOpEnvelope(env, {
        requestId: env.requestId,
        opName: "revit.apply.parameter-values",
      });
      expect(classified.outcome.kind).toBe("refused");
      return;
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RevitAgentRpcError);
    const rpcErr = caught as RevitAgentRpcError;
    expect(rpcErr.peError?.code).toBe(ERROR_CODES.FENCE_REQUIRED);
  });

  test("2. scripting.execute non-succeeded statuses map to failed/cancelled, never committed", async () => {
    const pipe = operatorClient.forPipe(operatorHost.info.pipeName, PE_TOOLS_PRODUCT_ID);
    const doc = (await pipe.listDocs()).documents[0]!;
    for (const [mode, expectedVerdict, expectedCode] of [
      ["compile_error", "failed", "SCRIPT_COMPILATION_FAILED"],
      ["timed_out", "failed", ERROR_CODES.TIMEOUT],
      ["runtime_failed", "failed", "SCRIPT_RUNTIME_FAILED"],
      ["cancelled", "cancelled", ERROR_CODES.CANCELLED],
    ] as const) {
      const env = await invokeRawEnvelope(operatorClient, operatorHost.info.pipeName, {
        requestId: randomUUID(),
        opName: "scripting.execute",
        input: { mode },
        expectedFence: doc.fence,
      });
      expect(env.verdict).toBe(expectedVerdict);
      expect(env.verdict).not.toBe("committed");
      expect(env.error?.code).toBe(expectedCode);
    }
  });

  test("3. Constraints participate in durable RequestDigest (mismatch -> CLAIM_CONFLICT, match -> replay)", async () => {
    const pipe = operatorClient.forPipe(operatorHost.info.pipeName, PE_TOOLS_PRODUCT_ID);
    const doc = (await pipe.listDocs()).documents[0]!;
    const requestId = randomUUID();
    const first = await pipe.invokeOp({
      requestId,
      opName: "revit.apply.parameter-values",
      input: { edits: [{ id: 1 }] },
      expectedFence: doc.fence,
      constraints: { allowCentralWrite: false, linksPolicy: "allow" },
    });
    expect(first.verdict).toBe("committed");

    const replay = await pipe.invokeOp({
      requestId,
      opName: "revit.apply.parameter-values",
      input: { edits: [{ id: 1 }] },
      expectedFence: doc.fence,
      constraints: { allowCentralWrite: false, linksPolicy: "allow" },
    });
    expect(replay.verdict).toBe("committed");
    expect(replay.requestDigest).toBe(first.requestDigest);

    await expect(
      pipe.invokeOp({
        requestId,
        opName: "revit.apply.parameter-values",
        input: { edits: [{ id: 1 }] },
        expectedFence: doc.fence,
        constraints: { allowCentralWrite: true, linksPolicy: "refuse" },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof RevitAgentRpcError && err.peError?.code === ERROR_CODES.CLAIM_CONFLICT,
    );
  });

  test("4. SIGKILL on pe-revit serve --stdio rejects watchEvents promptly and revit-transport reconnects", async () => {
    const transportClient = new RevitAgentClient({
      cliBinary: "dotnet",
      cliPrefixArgs: ["tool", "run", "pe-revit", "--"],
      expectedProductId: PE_TOOLS_PRODUCT_ID,
      stateRoot: operatorHost.info.stateRoot,
      defaultTimeoutMs: 15_000,
    });
    const scope = Scope.makeUnsafe();
    try {
      const layer = desktopRevitTransportLayer({
        pollInterval: "200 millis",
        rpcTimeout: "10 seconds",
        eventsSilenceTimeout: "20 seconds",
      }).pipe(Layer.provide(Layer.succeed(RevitOperatorClient, transportClient)));
      const ctx = await settle(Layer.build(layer).pipe(Scope.provide(scope)));
      const transport = Context.get(ctx, RevitTransport);

      await settle(
        transport.roster.pipe(
          Stream.filter((r) => r.sessions.some((s) => s.sessionId === operatorHost.info.launchId)),
          Stream.runHead,
        ),
      );

      const { lostTag, killedPid, preKillCursor, cursor } = await settle(
        Effect.gen(function* () {
          const preKillSeen = yield* Deferred.make<number>();
          const firstStreamDeferred = yield* Deferred.make<string>();
          const reader = yield* Effect.forkChild(
            transport.events(operatorHost.info.launchId, 0).pipe(
              Stream.runForEach((evt) =>
                evt.eventType === "doc.changed"
                  ? Deferred.succeed(preKillSeen, evt.cursor).pipe(Effect.asVoid)
                  : Effect.void,
              ),
              Effect.catch((lost) => Deferred.succeed(firstStreamDeferred, lost._tag)),
            ),
          );

          yield* Effect.promise(async () => {
            await expect.poll(() => transportClient.childPid, { timeout: 5_000 }).not.toBeNull();
          });
          yield* Effect.sleep("150 millis");
          const preEmitted = yield* Effect.promise(() =>
            operatorClient.forPipe(operatorHost.info.pipeName, PE_TOOLS_PRODUCT_ID).invokeOp({
              requestId: randomUUID(),
              opName: "loopback.emit-event",
              input: {},
            }),
          );
          expect(preEmitted.verdict).toBe("committed");
          const beforeKill = yield* Deferred.await(preKillSeen).pipe(Effect.timeout("5 seconds"));

          const killed = transportClient.childPid!;
          process.kill(killed, "SIGKILL");

          const lost = yield* Deferred.await(firstStreamDeferred).pipe(Effect.timeout("5 seconds"));
          yield* Fiber.interrupt(reader);

          const received = yield* Deferred.make<number>();
          const resubFiber = yield* Effect.forkChild(
            transport.events(operatorHost.info.launchId, beforeKill).pipe(
              Stream.runForEach((evt) =>
                evt.eventType === "doc.changed" && evt.cursor > beforeKill
                  ? Deferred.succeed(received, evt.cursor).pipe(Effect.asVoid)
                  : Effect.void,
              ),
              Effect.ignore,
            ),
          );
          yield* Effect.sleep("250 millis");
          const emitted = yield* Effect.promise(() =>
            operatorClient.forPipe(operatorHost.info.pipeName, PE_TOOLS_PRODUCT_ID).invokeOp({
              requestId: randomUUID(),
              opName: "loopback.emit-event",
              input: {},
            }),
          );
          expect(emitted.verdict).toBe("committed");
          const gotCursor = yield* Deferred.await(received).pipe(Effect.timeout("5 seconds"));
          yield* Fiber.interrupt(resubFiber);
          return {
            lostTag: lost,
            killedPid: killed,
            preKillCursor: beforeKill,
            cursor: gotCursor,
          };
        }),
      );
      expect(lostTag).toBe("TransportLost");
      expect(preKillCursor).toBeGreaterThan(0);
      expect(cursor).toBeGreaterThan(preKillCursor);
      expect(transportClient.childPid).not.toBe(killedPid);
    } finally {
      await settle(Scope.close(scope, Exit.void));
      await transportClient.close().catch(() => {});
    }
  });

  test("5. user-owned session refuses agent.shutdown with USER_OWNED_SESSION", async () => {
    const userPipe = operatorClient.forPipe(userOwnedHost.info.pipeName, PE_TOOLS_PRODUCT_ID);
    await expect(userPipe.shutdown({ reason: "seam-test" })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof RevitAgentRpcError &&
        (err.peError?.code === ERROR_CODES.USER_OWNED_SESSION ||
          err.message.includes(ERROR_CODES.USER_OWNED_SESSION)),
    );
  });

  test("15. a session whose process died without a stop is not one the Host may still act on", async () => {
    const launchId = "l-seam-dies";
    const host = await startLoopback({
      stateRoot: join(tmpRoot, "sdk-state"),
      launchId,
      pipeName: `pe_seam_dies_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
    });
    const observe = async () =>
      (await operatorClient.listSessions()).find((row) => row.launchId === launchId)!;
    expect(sessionMayBeLive(await observe())).toBe(true);
    process.kill(host.info.pid, "SIGKILL");
    await expect.poll(async () => (await observe()).state).toBe("gone");
    expect(sessionMayBeLive(await observe())).toBe(false);
  });

  test("6 & 8. saved_as lineage preserves keyEpoch + LinkedSources/VersionKnown, and native-receipts-route resolves by launchId + doc openIncarnationId", async () => {
    const scope = Scope.makeUnsafe();
    const hostDir = mkdtempSync(join(tmpdir(), "pe-seam-fleet-"));
    const blobs = BlobStore.of({
      put: () => Effect.succeed({ sha256: "0".repeat(64) as Sha256, sizeBytes: 0 }),
      get: () => Effect.succeed(Option.none()),
      stat: () => Effect.succeed(Option.none()),
      stream: () => Stream.empty,
    });
    const config: DesktopHostConfigValue = {
      ...resolveDesktopHostConfig(),
      lane: "dev",
      serviceName: "seam-host",
      rootPath: hostDir,
      stateTree: () => stateTree(hostDir),
    };
    const transportLayer = desktopRevitTransportLayer({
      config: { ...config, sourceRoot: null },
      pollInterval: "200 millis",
      rpcTimeout: "10 seconds",
      eventsSilenceTimeout: "20 seconds",
    }).pipe(Layer.provide(Layer.succeed(RevitOperatorClient, operatorClient)));
    const fleetLayer = revitFleetLayer.pipe(
      Layer.provideMerge(transportLayer),
      Layer.provide(Layer.succeed(BlobStore, blobs)),
    );
    const factsDbPath = join(hostDir, "facts.db");
    const facts = new HostFacts(() => sharedPeDb(factsDbPath), Date.now);
    const telemetry = createReceiptExport(
      {} as AuthorityDb["Service"],
      { host: null, web: null },
      undefined,
      settle,
    );
    const observations = new RevitObservations(facts);
    try {
      const fleetCtx = await settle(Layer.build(fleetLayer).pipe(Scope.provide(scope)));
      const fleet = Context.get(fleetCtx, RevitFleet);

      await expect
        .poll(
          async () => {
            const r = await settle(fleet.roster);
            return r.documents.find((d) => d.sessionId === operatorHost.info.launchId);
          },
          { timeout: 10_000 },
        )
        .toMatchObject({
          act: {
            key: operatorHost.info.docKey,
            fence: {
              incarnationId: operatorHost.info.openIncarnationId,
              openId: "1",
              keyEpoch: 0,
            },
          },
        });

      const httpLayer = Layer.mergeAll(
        Layer.succeedContext(fleetCtx),
        NodeHttpServer.layerHttpServices,
        Layer.succeed(HostConfig, {
          lane: config.lane,
          serviceName: config.serviceName,
          buildStamp: "seam-build-1",
          revit: true,
        }),
        Layer.succeed(ReceiptExport, telemetry),
        Layer.succeed(RequestIdentity, {
          requestId: randomUUID(),
          caller: { kind: "human", via: "local" },
          readOnly: false,
        }),
      );
      const httpApp = await settle(
        HttpRouter.toHttpEffect(
          nativeReceiptsRoute(observations).pipe(Layer.provide(httpLayer)),
        ).pipe(Scope.provide(scope)),
      );
      const handler = await settle(
        NodeHttpServer.makeHandler(httpApp, { scope }).pipe(Effect.provide(httpLayer)),
      );
      const server = createServer(handler);
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
      const addr = server.address();
      const port = addr && typeof addr !== "string" ? addr.port : 0;
      const procStartMs = ticksToUnixMs(
        String(operatorHost.info.processStartUtcTicks),
        operatorHost.info.createdAtUtc,
      );
      try {
        const goodObs = await fetch(`http://127.0.0.1:${port}/api/revit/observations`, {
          method: "POST",
          headers: {
            [HOST_RUNTIME_SERVICE_HEADER]: "seam-host",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            launchId: operatorHost.info.launchId,
            processId: operatorHost.info.pid,
            processStartUtcUnixMs: procStartMs,
            buildStamp: "seam-build-1",
            observation: {
              source: "revit",
              at: Date.now(),
              target: {
                key: operatorHost.info.docKey,
                fence: {
                  incarnationId: operatorHost.info.openIncarnationId,
                  openId: "1",
                  keyEpoch: 0,
                },
              },
              event: { kind: "active" },
            },
          }),
        });
        expect(goodObs.status).toBe(204);

        const wrongDocInc = await fetch(`http://127.0.0.1:${port}/api/revit/observations`, {
          method: "POST",
          headers: {
            [HOST_RUNTIME_SERVICE_HEADER]: "seam-host",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            launchId: operatorHost.info.launchId,
            processId: operatorHost.info.pid,
            processStartUtcUnixMs: procStartMs,
            buildStamp: "seam-build-1",
            observation: {
              source: "revit",
              at: Date.now(),
              target: {
                key: operatorHost.info.docKey,
                fence: {
                  incarnationId: operatorHost.info.agentId,
                  openId: "1",
                  keyEpoch: 0,
                },
              },
              event: { kind: "active" },
            },
          }),
        });
        expect(wrongDocInc.status).toBe(409);
      } finally {
        server.close();
      }

      const pipe = operatorClient.forPipe(operatorHost.info.pipeName, PE_TOOLS_PRODUCT_ID);
      const beforeDoc = (await pipe.listDocs()).documents[0]!;
      expect(beforeDoc.basis?.linkedSources?.[0]?.versionKnown).toBe(true);
      expect(beforeDoc.basis?.savedRevision).toBe(1);
      expect(beforeDoc.basis?.numberOfSaves).toBe(2);

      const basisChecked = documentBasisSchema.parse({
        key: beforeDoc.key.id,
        source: beforeDoc.key.id,
        fence: {
          incarnationId: beforeDoc.fence.openIncarnationId,
          openId: String(beforeDoc.fence.openSequence),
          keyEpoch: 0,
        },
        revision: beforeDoc.fence.revisionSequence,
        savedRevision: beforeDoc.basis?.savedRevision,
        documentVersionGuid: beforeDoc.basis?.documentVersionGuid,
        numberOfSaves: beforeDoc.basis?.numberOfSaves,
        fingerprint: beforeDoc.basis?.fingerprint,
        linkedSources: beforeDoc.basis?.linkedSources,
      });
      expect(basisChecked.linkedSources?.[0]?.versionKnown).toBe(true);
      expect(basisChecked.savedRevision).toBe(1);

      const saveRes = await pipe.saveDocument({
        documentKeyId: beforeDoc.key.id,
        mode: "save-as",
        targetPath: "/models/Hospital_SavedAs.rvt",
        expectedFence: beforeDoc.fence,
      });
      expect(saveRes.saved).toBe(true);
      expect(saveRes.document.key.id).toBe("file:bbbbbbbbbbbbbbbbbbbbbbbb");
      expect(saveRes.document.basis?.linkedSources?.[0]?.versionKnown).toBe(true);
      expect(saveRes.document.basis?.numberOfSaves).toBe(3);

      await expect
        .poll(
          async () => {
            const r = await settle(fleet.roster);
            const doc = r.documents.find((d) => d.sessionId === operatorHost.info.launchId);
            const lin = r.lineage?.find((l) => l.toKey === "file:bbbbbbbbbbbbbbbbbbbbbbbb");
            return { docKey: doc?.act.key, docEpoch: doc?.act.fence.keyEpoch, lin };
          },
          { timeout: 10_000 },
        )
        .toMatchObject({
          docKey: "file:bbbbbbbbbbbbbbbbbbbbbbbb",
          docEpoch: 1,
          lin: {
            kind: "save-as",
            fromKey: "file:aaaaaaaaaaaaaaaaaaaaaaaa",
            toKey: "file:bbbbbbbbbbbbbbbbbbbbbbbb",
            fromFence: { keyEpoch: 0 },
            toFence: { keyEpoch: 1 },
          },
        });

      const rosterAfter = await settle(fleet.roster);
      const liveAfter = rosterAfter.documents.find(
        (d) => d.sessionId === operatorHost.info.launchId,
      )!;
      const expectedFence = buildExpectedFence(liveAfter.act, liveAfter);
      expect(expectedFence.documentKeyId).toBe(liveAfter.act.key);
      const reqEnv = buildOpRequestEnvelope(
        {
          requestId: randomUUID(),
          intentSha: "0".repeat(64) as never,
          sessionId: operatorHost.info.launchId,
          key: "revit.apply.parameter-values",
          body: {},
          target: liveAfter.act,
          via: "seam",
        },
        liveAfter,
      );
      expect(reqEnv.expectedFence?.documentKeyId).toBe(liveAfter.act.key);
      expect((reqEnv.metadata as { key?: string }).key).toBe(liveAfter.act.key);
    } finally {
      await telemetry.close().catch(() => {});
      closeSharedPeDb(factsDbPath);
      await settle(Scope.close(scope, Exit.void));
      rmSync(hostDir, { recursive: true, force: true });
    }
  });

  test("7. contributions.ts surfaces ok:false seat.dismiss, failed session.hr, and thrown pre-effect refusals cleanly", async () => {
    let hrResult: {
      applied: boolean;
      restarted: boolean;
      restartRequired: boolean;
      reopenedDocuments: string[];
      reasons: string[];
    } = {
      applied: false,
      restarted: false,
      restartRequired: false,
      reopenedDocuments: [],
      reasons: ["CS1002: ; expected"],
    };
    const fakeOperator = {
      seatDismiss: async () => ({
        ok: false,
        outcome: "button-not-found",
        detail: "Dialog disappeared before close.",
      }),
      hotReloadSession: async () => hrResult,
      forPipe: () => ({
        saveDocument: async () => {
          throw new RevitAgentRpcError(
            "DOC_FENCE_MISMATCH: stale fence",
            409,
            "{}",
            { code: ERROR_CODES.DOC_FENCE_MISMATCH, message: "Stale fence", retryable: false },
            null,
          );
        },
      }),
    } as unknown as RevitOperatorService;

    const step = makeRevitOperatorStep(fakeOperator);
    const dismissOutcome = await settle(
      step.dispatch({
        requestId: randomUUID(),
        key: "instances.answer",
        input: {
          rpc: "seat.dismiss",
          params: {
            pid: 1234,
            hwndHex: "0x2329",
            action: "close",
            leaseId: "lease-1",
          },
        },
      }),
    );
    expect(dismissOutcome.kind).toBe("failed");

    const hrFailedOutcome = await settle(
      step.dispatch({
        requestId: randomUUID(),
        key: "instances.restart",
        input: {
          rpc: "session.hr",
          params: {
            launchId: "l-hr-test",
            projectPath: "/tmp/Pe.App.csproj",
            restart: true,
          },
        },
      }),
    );
    expect(hrFailedOutcome.kind).toBe("failed");
    if (hrFailedOutcome.kind === "failed") {
      expect(hrFailedOutcome.message).toContain("CS1002: ; expected");
    }

    hrResult = {
      applied: false,
      restarted: true,
      restartRequired: false,
      reopenedDocuments: [],
      reasons: ["Failed to reopen model.rvt"],
    };
    const hrReopenFailedOutcome = await settle(
      step.dispatch({
        requestId: randomUUID(),
        key: "instances.restart",
        input: {
          rpc: "session.hr",
          params: {
            launchId: "l-hr-test",
            projectPath: "/tmp/Pe.App.csproj",
            restart: true,
          },
        },
      }),
    );
    expect(hrReopenFailedOutcome.kind).toBe("failed");
    if (hrReopenFailedOutcome.kind === "failed") {
      expect(hrReopenFailedOutcome.message).toContain("Failed to reopen model.rvt");
    }

    hrResult = {
      applied: true,
      restarted: true,
      restartRequired: false,
      reopenedDocuments: [],
      reasons: [],
    };
    const hrRestartedOutcome = await settle(
      step.dispatch({
        requestId: randomUUID(),
        key: "instances.restart",
        input: {
          rpc: "session.hr",
          params: {
            launchId: "l-hr-test",
            projectPath: "/tmp/Pe.App.csproj",
            restart: true,
          },
        },
      }),
    );
    expect(hrRestartedOutcome.kind).toBe("succeeded");

    const refusedOutcome = await settle(
      step.dispatch({
        requestId: randomUUID(),
        key: "instances.save",
        input: {
          rpc: "docs.save",
          pipeName: "pe_pipe_test",
          params: {
            documentKeyId: "file:aaaaaaaaaaaaaaaaaaaaaaaa",
            mode: "save",
          },
        },
      }),
    );
    expect(refusedOutcome.kind).toBe("refused");
  });

  test("9. session-route returns real SDK s/j logs, session-filtered durable ops, and schema-valid recents", async () => {
    const appData = join(tmpRoot, "appdata");
    const revit2026Dir = join(appData, "Autodesk", "Revit", "Autodesk Revit 2026");
    mkdirSync(revit2026Dir, { recursive: true });
    const iniText =
      "[Recent File List]\r\nFile1=C:\\Models\\Clinic.rvt\r\nFile2=cld://US/{11111111-1111-1111-1111-111111111111}Proj/{22222222-2222-2222-2222-222222222222}Tower.rvt\r\n";
    writeFileSync(
      join(revit2026Dir, "Revit.ini"),
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(iniText, "utf16le")]),
    );
    const userOpRequestId = randomUUID();
    const userPipe = operatorClient.forPipe(userOwnedHost.info.pipeName, PE_TOOLS_PRODUCT_ID);
    const userDoc = (await userPipe.listDocs()).documents[0]!;
    await userPipe.invokeOp({
      requestId: userOpRequestId,
      opName: "revit.apply.parameter-values",
      expectedFence: userDoc.fence,
      input: { edits: [] },
    });

    const prevAppData = process.env.PE_REVIT_APPDATA;
    const prevStateRoot = process.env.PE_REVIT_STATE_ROOT;
    process.env.PE_REVIT_APPDATA = appData;
    process.env.PE_REVIT_STATE_ROOT = operatorHost.info.stateRoot;
    try {
      const config: DesktopHostConfigValue = {
        ...resolveDesktopHostConfig(),
        revitState: { kind: "machine" },
      };
      const readWithLoopback = async (
        req: Parameters<Effect.Success<ReturnType<typeof makeSdkReadings>>>[0],
        op: RevitOperatorService = operatorClient,
      ) =>
        settle(
          Effect.scoped(
            Effect.gen(function* () {
              const reader = yield* makeSdkReadings(() => {
                throw new Error("unused");
              });
              return yield* reader(req);
            }),
          ).pipe(
            Effect.provide(
              Layer.mergeAll(
                DesktopHostConfig.layer(config),
                Layer.succeed(RevitOperatorClient, op),
              ),
            ),
          ),
        );

      const logs = (await readWithLoopback({
        kind: "sdk",
        read: "logs",
        session: { id: operatorHost.info.launchId },
        tail: 20,
      })) as {
        launchId: string;
        sessionDir: string | null;
        logFiles: string[];
        tailLines: string[];
        items: string[];
      };
      expect(logs.launchId).toBe(operatorHost.info.launchId);
      expect(logs.sessionDir?.replaceAll("\\", "/")).toContain("/s/");
      expect(logs.logFiles.some((f) => f.endsWith("startup.log"))).toBe(true);
      expect(logs.logFiles.some((f) => f.endsWith("journal.0000.txt"))).toBe(true);
      expect(logs.tailLines.some((l) => l.includes("loopback-started"))).toBe(true);
      expect(logs.tailLines.some((l) => l.includes("loopback journal"))).toBe(true);
      expect(logs.items).toEqual(logs.tailLines);

      const opSessionOps = (await readWithLoopback({
        kind: "sdk",
        read: "ops",
        session: { id: operatorHost.info.launchId },
        tail: 50,
      })) as { operations: OpEnvelope[]; items: OpEnvelope[] };
      expect(opSessionOps.operations.length).toBeGreaterThan(0);
      expect(opSessionOps.operations.some((o) => o.requestId === userOpRequestId)).toBe(false);
      expect(opSessionOps.items.length).toBe(opSessionOps.operations.length);

      const userSessionOps = (await readWithLoopback({
        kind: "sdk",
        read: "ops",
        session: { id: userOwnedHost.info.launchId },
        tail: 50,
      })) as { operations: OpEnvelope[]; items: OpEnvelope[] };
      expect(userSessionOps.operations.some((o) => o.requestId === userOpRequestId)).toBe(true);
      expect(
        userSessionOps.operations.every(
          (o) => !opSessionOps.operations.some((other) => other.requestId === o.requestId),
        ),
      ).toBe(true);

      const emptyOperator = {
        listSessions: async () => [],
      } as unknown as RevitOperatorService;
      const recents = (await readWithLoopback({ kind: "sdk", read: "recents" }, emptyOperator)) as {
        result: { recents: unknown[] };
      };
      expect(recents.result.recents.length).toBe(2);
      for (const row of recents.result.recents) {
        expect(capabilityRecentSchema.safeParse(row).success).toBe(true);
      }

      const mappedCloud = cloudDocEntryToCapabilityRecent(
        {
          revitMajorYear: 2026,
          region: "US",
          projectGuid: "33333333-3333-3333-3333-333333333333",
          modelGuid: "44444444-4444-4444-4444-444444444444",
          localPath: "/cache/Hospital.rvt",
          title: "Hospital",
        },
        3,
      );
      expect(mappedCloud.isCloud).toBe(true);
      expect(mappedCloud.title).toBe("Hospital");
    } finally {
      if (prevAppData === undefined) delete process.env.PE_REVIT_APPDATA;
      else process.env.PE_REVIT_APPDATA = prevAppData;
      if (prevStateRoot === undefined) delete process.env.PE_REVIT_STATE_ROOT;
      else process.env.PE_REVIT_STATE_ROOT = prevStateRoot;
    }
  });

  test("11. machine census passes liveOnly:true, reads the dialogs of every live Revit, and keeps autostart off first-census path", async () => {
    const listArgs: unknown[] = [];
    const dialogPids: number[] = [];
    const config: DesktopHostConfigValue = {
      ...resolveDesktopHostConfig(),
      lane: "dev",
      sourceRoot: "/repo/mine",
    };
    const ownedLive = {
      launchId: "l-owned",
      revitMajorYear: 2026,
      revitProductVersion: "26.0.0.0",
      runtimeTfm: "net10.0",
      shape: "isolated" as const,
      process: { pid: 1111, startTimeUtcTicks: "639000000000000000" },
      state: "ready" as const,
      custody: "operator",
      lane: "dev",
      sourceRoot: "/repo/mine",
      products: [{ productId: PE_TOOLS_PRODUCT_ID, productSlug: "PeTools", pipeName: "p1" }],
      createdAtUtc: new Date().toISOString(),
    };
    const foreignLive = {
      ...ownedLive,
      launchId: "l-foreign",
      process: { pid: 2222, startTimeUtcTicks: "639000000000000000" },
      sourceRoot: "/repo/other",
    };
    const fakeOp = {
      listSessions: async (opts?: unknown) => {
        listArgs.push(opts);
        return [ownedLive, foreignLive];
      },
      seatDialogs: async (pid: number) => {
        dialogPids.push(pid);
        if (pid === 2222) throw new Error("RPC lost");
        return { dialogs: [] };
      },
      listRevitInstalls: async () => [],
    } as unknown as RevitOperatorService;

    const claim = (await settle(Deferred.make())) as Parameters<typeof machineSources>[4];
    const fakeFleet = {
      roster: Effect.succeed({ sessions: [], documents: [], complete: true }),
    } as unknown as RevitFleet["Service"];
    const fakeUpdate = {
      current: () => ({
        phase: "idle" as const,
        automatic: false,
        check: null,
        pausedVersion: null,
        planLeg: { observedAtUtc: null, attemptedAtUtc: null, error: null },
      }),
      refresh: async () => fakeUpdate.current(),
      apply: async () => ({ ok: false }),
      observe: () => () => {},
      announce: () => {},
    } as unknown as Parameters<typeof machineSources>[2];

    const sources = machineSources(fakeFleet, fakeOp, fakeUpdate, config, claim);
    const sessions = await settle(sources.sessions());
    expect(listArgs).toEqual([{ liveOnly: true }]);
    expect(dialogPids).toEqual([1111, 2222]);
    expect(sessions.find((s) => s.launchId === "l-foreign")?.execution?.allowed).toBe(false);
    expect(sessions.map((s) => [s.launchId, s.dialogs, s.dialogsUnread])).toEqual([
      ["l-owned", [], null],
      ["l-foreign", null, "RPC lost"],
    ]);

    let resolveAutostart!: (value: "on") => void;
    const autostartPromise = new Promise<"on">((resolve) => {
      resolveAutostart = resolve;
    });
    const scope = await settle(Scope.make());
    try {
      const ownerCtx = await settle(
        Layer.build(
          MachineOwner.layer({
            host: () =>
              Effect.succeed({
                runtimeMatch: "disconnected" as const,
                runtimeRefusal: null,
                serviceName: "host",
                instanceId: "inst-1",
                version: "0.7.54",
                payload: "installed" as const,
                process: { pid: process.pid, processStartUtc: new Date().toISOString() },
                port: 12345,
                startedBy: null,
                autostart: null,
                sourceRoot: null,
                installedRoot: "/install",
                uptimeSeconds: 1,
                canonicalUrl: "http://127.0.0.1:12345",
              }),
            autostart: () => Effect.promise(() => autostartPromise),
            peers: () => Effect.succeed([]),
            sessions: () => Effect.succeed([]),
            documents: () => Effect.succeed([]),
            holdings: () => Effect.succeed([]),
            attachments: () => Effect.succeed([]),
            years: () => Effect.succeed([2026]),
            update: fakeUpdate,
          }),
        ).pipe(Scope.provide(scope)),
      );
      const owner = Context.get(ownerCtx, MachineOwner);
      const published: Array<ReturnType<typeof owner.current>> = [];
      await settle(
        owner
          .start(() => (snapshot) => {
            published.push(snapshot);
          })
          .pipe(Scope.provide(scope)),
      );
      await expect.poll(() => published.length, { timeout: 2_000 }).toBeGreaterThanOrEqual(1);
      expect(published[0]?.host?.autostart).toBeNull();
      resolveAutostart("on");
      await expect.poll(() => owner.current().host?.autostart, { timeout: 2_000 }).toBe("on");
    } finally {
      await settle(Scope.close(scope, Exit.void));
    }
  });

  test("10. startHostStopGuard handles busy refusal & idle stop, and update-route stays installing on detached handoff", async () => {
    const installRoot = join(tmpRoot, "installed-root");
    mkdirSync(installRoot, { recursive: true });
    let busy: string | false = "Pea has an active turn running.";
    let shutdownCalls = 0;
    const prevTmp = process.env.TMPDIR;
    if (process.platform !== "win32") process.env.TMPDIR = "/tmp";
    const stopGuard = await startHostStopGuard(installRoot, {
      isBusy: () => busy,
      requestShutdown: () => {
        shutdownCalls += 1;
      },
    });
    try {
      const busyReply = await queryStopPipe(stopGuard.pipePath);
      expect(busyReply).toBe("BUSY:Pea has an active turn running.");
      expect(shutdownCalls).toBe(0);

      busy = false;
      const okReply = await queryStopPipe(stopGuard.pipePath);
      expect(okReply).toMatch(/^OK \d+ \d+$/);
      await expect.poll(() => shutdownCalls, { timeout: 2_000 }).toBe(1);
    } finally {
      await stopGuard.close().catch(() => {});
      if (process.platform !== "win32") {
        if (prevTmp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = prevTmp;
      }
    }

    writeFileSync(
      join(installRoot, productPathNames.installManifestFileName),
      JSON.stringify({ product: "Pe.Tools", vendor: "Positive Energy", version: "0.7.54" }),
    );
    writeFileSync(join(installRoot, "releases.json"), JSON.stringify({ schemaVersion: 1 }));
    writeFileSync(join(installRoot, "releases.json.p7s"), "sig");
    writeFileSync(join(installRoot, "release-publisher-policy.json"), "{}");
    const facts: UpdateFact[] = [];
    let updateShutdowns = 0;
    const reader = createInstalledUpdateReader({
      config: {
        ...resolveDesktopHostConfig(),
        lane: "installed",
        rootPath: installRoot,
        installedRoot: installRoot,
        stateTree: () => stateTree(installRoot),
      },
      operator: {
        getUpdateStatus: async () => ({
          stateRoot: installRoot,
          productId: "Pe.Tools",
          latestReceipts: null,
        }),
        checkUpdate: async () => ({
          ok: true,
          mode: "check",
          planId: "plan-next",
          targetSemVer: "0.7.55",
          isRollback: false,
        }),
        applyUpdate: async () => ({
          ok: true,
          mode: "apply",
          planId: "plan-next",
          targetSemVer: "0.7.55",
          isRollback: false,
        }),
      } as unknown as RevitOperatorService,
      fact: (f) => facts.push(f),
      onShutdownRequested: () => {
        updateShutdowns += 1;
      },
    });
    await reader.refresh(true);
    const out = await reader.apply("plan-next", "web");
    expect(out.ok).toBe(true);
    expect(reader.current().phase).toBe("installing");
    expect(facts).toEqual([]);
    expect(updateShutdowns).toBe(1);
  });

  test("12. >512 event overflow emits resyncRequired and keeps live event delivery flowing", async () => {
    const pipe = operatorClient.forPipe(operatorHost.info.pipeName, PE_TOOLS_PRODUCT_ID);
    const burst = await pipe.invokeOp({
      requestId: randomUUID(),
      opName: "loopback.emit-event",
      input: { count: 550 },
    });
    expect(burst.verdict).toBe("committed");
    const burstCursor = (burst.result as { readonly cursor: number }).cursor;
    expect(burstCursor).toBeGreaterThanOrEqual(550);

    const streamClient = new RevitAgentClient({
      cliBinary: "dotnet",
      cliPrefixArgs: ["tool", "run", "pe-revit", "--"],
      expectedProductId: PE_TOOLS_PRODUCT_ID,
      stateRoot: operatorHost.info.stateRoot,
      defaultTimeoutMs: 15_000,
    });
    const abort = new AbortController();
    try {
      const observed: Array<{ readonly eventType: string; readonly cursor: number }> = [];
      let triggeredAfterResync = false;
      for await (const evt of streamClient.watchEvents({
        pipeName: operatorHost.info.pipeName,
        afterCursor: 1,
        signal: abort.signal,
      })) {
        observed.push({ eventType: evt.eventType, cursor: evt.cursor });
        if (evt.eventType === "resync.required" && !triggeredAfterResync) {
          triggeredAfterResync = true;
          await pipe.invokeOp({
            requestId: randomUUID(),
            opName: "loopback.emit-event",
            input: { count: 1 },
          });
        } else if (evt.eventType === "doc.changed" && evt.cursor > burstCursor) {
          abort.abort();
          break;
        }
      }
      expect(observed[0]?.eventType).toBe("resync.required");
      expect(observed.some((e) => e.eventType === "doc.changed" && e.cursor > burstCursor)).toBe(
        true,
      );
    } finally {
      abort.abort();
      await streamClient.close().catch(() => {});
    }
  });

  test("13. family.temporary.acquire (status: held) and document.temporary.release succeed via public gateway and refuse invalid fence", async () => {
    const scope = Scope.makeUnsafe();
    const hostDir = mkdtempSync(join(tmpdir(), "pe-seam-gateway-"));
    const blobs = BlobStore.of({
      put: () => Effect.succeed({ sha256: "0".repeat(64) as Sha256, sizeBytes: 0 }),
      get: () => Effect.succeed(Option.none()),
      stat: () => Effect.succeed(Option.none()),
      stream: () => Stream.empty,
    });
    const config: DesktopHostConfigValue = {
      ...resolveDesktopHostConfig(),
      lane: "dev",
      serviceName: "seam-gateway-host",
      rootPath: hostDir,
      stateTree: () => stateTree(hostDir),
    };
    const transportLayer = desktopRevitTransportLayer({
      config: { ...config, sourceRoot: null },
      pollInterval: "200 millis",
      rpcTimeout: "10 seconds",
      eventsSilenceTimeout: "20 seconds",
    }).pipe(Layer.provide(Layer.succeed(RevitOperatorClient, operatorClient)));
    const fleetLayer = revitFleetLayer.pipe(
      Layer.provideMerge(transportLayer),
      Layer.provide(Layer.succeed(BlobStore, blobs)),
    );
    try {
      const ctx = await settle(Layer.build(fleetLayer).pipe(Scope.provide(scope)));
      const fleet = Context.get(ctx, RevitFleet);
      await expect
        .poll(
          async () => {
            const roster = await settle(fleet.roster);
            return roster.documents.find((d) => d.sessionId === operatorHost.info.launchId) ?? null;
          },
          { timeout: 10_000 },
        )
        .not.toBeNull();
      const roster = await settle(fleet.roster);
      const liveDoc = roster.documents.find((d) => d.sessionId === operatorHost.info.launchId)!;

      expect(
        docSummaryToAct({
          key: {
            id: liveDoc.act.key,
            kind: "project",
            isDetached: false,
            isWorkshared: false,
            isCentral: false,
          },
          fence: {
            documentKeyId: liveDoc.act.key,
            openIncarnationId: liveDoc.act.fence.incarnationId,
            openSequence: Number(liveDoc.act.fence.openId),
            revisionSequence: liveDoc.changeRevision,
            keyEpoch: 1,
          },
          isActive: true,
          openedAtUtc: new Date().toISOString(),
        }).fence.keyEpoch,
      ).toBe(1);

      const acquireCmd = gatewayExecutor(
        "family.temporary.acquire",
        fleet,
        () => Effect.void,
        pictureCaptures(join(hostDir, "pictures")),
      );
      const cmd = gatewayExecutor(
        "document.temporary.release",
        fleet,
        () => Effect.void,
        pictureCaptures(join(hostDir, "pictures")),
      );
      const sessionTarget = { kind: "session", session: operatorHost.info.launchId } as const;
      const docTarget = {
        kind: "document",
        key: liveDoc.act.key,
        fence: liveDoc.act.fence,
        session: operatorHost.info.launchId,
      } as const;
      const bindCtx = {
        target: sessionTarget,
        by: {
          requestId: randomUUID(),
          caller: { kind: "agent" as const, via: "mcp" as const },
          readOnly: false,
        },
        admissionId: randomUUID(),
      };
      const acquireBindCtx = { ...bindCtx, target: docTarget };
      const fakeStep = {
        native: (req: {
          readonly key: string;
          readonly sessionId: string;
          readonly target: typeof liveDoc.act | null;
          readonly body: Record<string, unknown>;
          readonly requestId: string;
        }) =>
          fleet.dispatch({
            requestId: req.requestId,
            sessionId: req.sessionId,
            key: req.key,
            body: req.body,
            target: req.target,
            via: "mcp",
            intentSha: "0".repeat(64) as Sha256,
          }),
      };

      const boundAcquire = (await settle(
        acquireCmd.bind(
          { acquisitionId: "acq-gateway-1", familyId: 101 },
          acquireBindCtx as never,
        ) as unknown as Effect.Effect<unknown, unknown>,
      )) as { readonly prepared: Parameters<typeof acquireCmd.run>[0] };
      expect(boundAcquire.prepared.kind).toBe("native-leaf");
      const acquireOut = await settle(
        acquireCmd.run(boundAcquire.prepared, fakeStep as never).pipe(Effect.provide(ctx)),
      );
      const acquireResult = acquireOut.result as {
        readonly status?: string;
        readonly document?: typeof liveDoc.act;
      };
      expect(acquireResult.status).toBe("held");
      expect(acquireResult.document).toEqual(liveDoc.act);

      const runBind = (input: Record<string, unknown>) =>
        settle(cmd.bind(input, bindCtx as never) as unknown as Effect.Effect<unknown, unknown>);

      const boundOk = (await runBind({
        acquisitionId: "acq-gateway-1",
        releaseId: "rel-gateway-1",
        expectedFence: acquireResult.document,
        discard: true,
      })) as { readonly prepared: Parameters<typeof cmd.run>[0] };
      expect(boundOk.prepared.kind).toBe("native-leaf");
      const okOut = await settle(
        cmd.run(boundOk.prepared, fakeStep as never).pipe(Effect.provide(ctx)),
      );
      expect((okOut.result as { readonly status?: string }).status).toBe("released");

      await expect(
        runBind({
          acquisitionId: "acq-gateway-2",
          releaseId: "rel-gateway-2",
          discard: true,
        }),
      ).rejects.toThrow();

      const boundWrongFence = (await runBind({
        acquisitionId: "acq-gateway-3",
        releaseId: "rel-gateway-3",
        expectedFence: {
          key: liveDoc.act.key,
          fence: { ...liveDoc.act.fence, incarnationId: "wrong-incarnation" },
        },
        discard: true,
      })) as { readonly prepared: Parameters<typeof cmd.run>[0] };
      await expect(
        settle(cmd.run(boundWrongFence.prepared, fakeStep as never).pipe(Effect.provide(ctx))),
      ).rejects.toThrow();
    } finally {
      await settle(Scope.close(scope, Exit.void));
      rmSync(hostDir, { recursive: true, force: true });
    }
  });

  test("14. prior succeeded receipt does not hide N+2 offer and manual POST /host/update returns 409 when busy", async () => {
    const installRoot = join(tmpRoot, "installed-offer-root");
    mkdirSync(installRoot, { recursive: true });
    writeFileSync(
      join(installRoot, productPathNames.installManifestFileName),
      JSON.stringify({ product: "Pe.Tools", vendor: "Positive Energy", version: "0.7.55" }),
    );
    writeFileSync(join(installRoot, "releases.json"), JSON.stringify({ schemaVersion: 1 }));
    writeFileSync(join(installRoot, "releases.json.p7s"), "sig");
    writeFileSync(join(installRoot, "release-publisher-policy.json"), "{}");

    let busy: string | false = "Pea has a live turn running.";
    let applyCalls = 0;
    let shutdownCalls = 0;
    const reader = createInstalledUpdateReader({
      config: {
        ...resolveDesktopHostConfig(),
        lane: "installed",
        rootPath: installRoot,
        installedRoot: installRoot,
        stateTree: () => stateTree(installRoot),
      },
      operator: {
        getUpdateStatus: async () => ({
          stateRoot: installRoot,
          productId: "Pe.Tools",
          latestReceipts: {
            productId: "Pe.Tools",
            planId: "plan-n1",
            install: {
              succeeded: true,
              msiExitCode: 0,
              targetSemVer: "0.7.55",
              targetMsiProductVersion: "0.7.55",
              isRollback: false,
              stagedSha256: "a".repeat(64),
              completedAtUtc: new Date().toISOString(),
            },
            successorHealth: {
              attempted: true,
              healthy: true,
              observedVersion: "0.7.55",
              completedAtUtc: new Date().toISOString(),
            },
          },
        }),
        checkUpdate: async () => ({
          ok: true,
          mode: "check",
          planId: "offer-n2",
          targetSemVer: "0.7.56",
          isRollback: false,
        }),
        applyUpdate: async () => {
          applyCalls += 1;
          return {
            ok: true,
            mode: "apply",
            planId: "offer-n2",
            targetSemVer: "0.7.56",
            isRollback: false,
          };
        },
      } as unknown as RevitOperatorService,
      isBusyForStop: () => busy,
      onShutdownRequested: () => {
        shutdownCalls += 1;
      },
    });

    await reader.setAutomatic(false);
    const refreshed = await reader.refresh(true);
    expect(refreshed.phase).toBeNull();
    const machineSnapshot: Machine = {
      observedAtUtc: new Date().toISOString(),
      host: null,
      revit: { years: [], sessions: [], unclassifiedAttachments: [] },
      update: refreshed,
      legs: {},
    };
    const waiting = planWaits(machineSnapshot);
    expect(waiting?.targetSemVer).toBe("0.7.56");
    expect(waiting?.planId).toBe("offer-n2");

    const httpLayer = Layer.mergeAll(
      NodeHttpServer.layerHttpServices,
      Layer.succeed(UpdateReader, reader),
    );
    const handler = HttpRouter.toWebHandler(Layer.mergeAll(updateRoutes, httpLayer));
    try {
      const busyResp = await handler.handler(
        new Request("http://127.0.0.1/host/update", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ planId: "offer-n2", surface: "web" }),
        }),
      );
      expect(busyResp.status).toBe(409);
      const busyBody = (await busyResp.json()) as {
        readonly accepted: boolean;
        readonly status: string;
        readonly error?: string;
      };
      expect(busyBody.accepted).toBe(false);
      expect(busyBody.status).toBe("refused");
      expect(busyBody.error).toContain("Pea has a live turn running.");
      expect(applyCalls).toBe(0);
      expect(shutdownCalls).toBe(0);

      busy = false;
      const okResp = await handler.handler(
        new Request("http://127.0.0.1/host/update", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ planId: "offer-n2", surface: "web" }),
        }),
      );
      expect(okResp.status).toBe(202);
      expect(applyCalls).toBe(1);
      expect(shutdownCalls).toBe(1);
    } finally {
      await handler.dispose();
    }
  });
});
