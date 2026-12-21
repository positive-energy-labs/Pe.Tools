/**
 * Real-filesystem and real in-process Host + SQLite + Layer-swapped `RevitTransport` proofs
 * (zero mocks, zero fake StepRunners, zero cast services) for `operation-script.ts` and
 * `gateway-actions.ts` script stamping:
 * 1. Real filesystem & `pe.db` `PodIndex` admission of shipped Pods without manifest `mode`,
 *    single-pass `freezeScript`, `scriptPodMemberBounds`, `scriptMemberFacts`, and `requireScriptSuccess`.
 * 2. Real booted Host (`desktopHostLayer` + `makePeAppLayer` + `ActionJournal` + `POST /actions`):
 *    - Workspace capture forwards `podDirectory` from the same capture and stamps `suppressDialogs`
 *      (`false` for human, `true` for pea) with zero `caller`/`holdOrigin`/`permissionMode`.
 *    - Model probes (`for.probes`) run `revit.detail.elements` with their own `probeStepId`,
 *      settle `incomplete` (HTTP 409) without executing `scripting.execute`, and pass on matching probes.
 *    - Replay identity recovers the persisted `pe.db` receipt with 0 new transport dispatches,
 *      and rejects reused `actionId` with changed input (`409 action.id-reused`).
 *    - Changed opening fence (`openId`) refuses before dispatching to `RevitTransport`.
 */
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, request as nodeHttpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { NodeHttpServer } from "@effect/platform-node";
import { documentKeySchema, type DocumentKey } from "@pe/host-contracts/agent";
import { HOST_CONTEXT_HEADER, hostProcessIdentity } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { scriptPodMemberBounds } from "@pe/host-contracts/generated";
import {
  serviceCredentials,
  type ServiceHostHandle,
} from "@pe/host-contracts/node/service-credentials";
import { productRoot, stateTree } from "@pe/host-contracts/node/service-identity";
import {
  ActionJournal,
  Refused,
  RevitFleet,
  RevitTransport,
  RunRegistry,
  type RevitSessionRef,
  type WireRequest,
} from "@pe/host-core";
import { closeAllSharedPeDbs, closeSharedPeDb } from "@pe/host-internal/sqlite";
import { Context, Deferred, Effect, Exit, Layer, Queue, Scope, Stream } from "effect";
import { HttpRouter } from "effect/http";
import { afterEach, describe, expect, test } from "vite-plus/test";
import {
  mkdtemp,
  mkdtempSync as makeIsolatedTempDir,
  stateMachine,
} from "../../../tests/isolated-home/storage.ts";
import { makePeAppLayer } from "../src/app.ts";
import { HOST_CONTRACT_VERSION } from "../src/build-stamp.ts";
import { desktopHostLayer } from "../src/compose.ts";
import {
  desktopPeDbPath,
  resolveDesktopHostConfig,
  toDesktopCapabilities,
} from "../src/desktop-config.ts";
import {
  freezeScript,
  requireScriptSuccess,
  resolvePodActScript,
  scriptMemberFacts,
} from "../src/operation-script.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import {
  bindPodIndex,
  createPodIndex,
  listPackages,
  stopPackageDiscovery,
} from "../src/pod-index.ts";
import type { DesktopReadRuntime } from "../src/reads/desktop-reads.ts";
import { settle } from "./effect-test.ts";

const repoRoot = resolve(import.meta.dirname, "../../../..");
const cleanup: string[] = [];
const prevHome = process.env.PE_TOOLS_PRODUCT_HOME;
const prevShared = process.env.PE_TOOLS_SHARED_ROOT;
const encoder = new TextEncoder();

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const jsonReply = (payload: unknown, status = 200) => ({
  status,
  body: encoder.encode(JSON.stringify(payload)),
});

function rawHttp(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; text: string }> {
  return new Promise((resolvePromise, reject) => {
    const parsed = new URL(url);
    const req = nodeHttpRequest(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolvePromise({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

afterEach(async () => {
  bindPodIndex(undefined);
  stopPackageDiscovery();
  closeAllSharedPeDbs();
  if (prevHome === undefined) delete process.env.PE_TOOLS_PRODUCT_HOME;
  else process.env.PE_TOOLS_PRODUCT_HOME = prevHome;
  if (prevShared === undefined) delete process.env.PE_TOOLS_SHARED_ROOT;
  else process.env.PE_TOOLS_SHARED_ROOT = prevShared;
  for (const dir of cleanup.splice(0))
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

async function makeTempHome(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  cleanup.push(root);
  const home = join(root, "home");
  const pods = join(home, "Pods");
  const state = join(root, "state");
  await mkdir(pods, { recursive: true });
  process.env.PE_TOOLS_PRODUCT_HOME = home;
  delete process.env.PE_TOOLS_SHARED_ROOT;
  return { root, home, pods, state };
}

describe("operation-script contracts and real in-process Host execution", () => {
  test("resolvePodActScript and freezeScript admit shipped Pods without manifest mode and carry podDirectory", async () => {
    const { pods, state } = await makeTempHome("pe-opscript-shipped-");
    for (const folder of ["hydronic", "snowdon-circuits", "snowdon-ducts", "document-profiler"]) {
      await cp(join(repoRoot, "examples", "pods", folder), join(pods, folder), { recursive: true });
    }
    const index = createPodIndex({
      machine: stateMachine(state),
      packages: () => listPackages({ podsRoots: pods }),
    });
    bindPodIndex(index);
    await index.ready;
    try {
      const resolved = await resolvePodActScript("script:@hydronic/pages/sizing/Heal.cs");
      expect(resolved).toBeDefined();
      expect(resolved && "problem" in resolved).toBe(false);
      if (resolved && !("problem" in resolved)) {
        expect(resolved.podDirectory).toBe(join(pods, "hydronic"));
        expect(resolved.sourceBundle.files.map((f) => f.path).sort()).toEqual([
          "pages/sizing/Heal.cs",
          "pod.json",
        ]);
      }

      const missing = await resolvePodActScript(
        "script:@hydronic/Heal.cs",
        "page:@hydronic/pages/sizing",
      );
      expect(missing).toEqual({
        problem:
          "script:@hydronic/Heal.cs is no declared script of an admitted package; did you mean /pages/sizing/Heal.cs?",
      });

      const frozen = await freezeScript({
        workspaceKey: "hydronic",
        sourcePath: "pages/sizing/Heal.cs",
      });
      expect(frozen?.podDirectory).toBe(join(pods, "hydronic"));
      expect(frozen?.sourceBundle.files.map((f) => f.path).sort()).toEqual([
        "pages/sizing/Heal.cs",
        "pod.json",
      ]);

      await index.setEnabled("pod:hydronic", false);
      await expect(
        freezeScript({ workspaceKey: "hydronic", sourcePath: "pages/sizing/Heal.cs" }),
      ).rejects.toThrow(/inactive|disabled/i);
      await expect(
        freezeScript({ sourcePath: "pages/sizing/Heal.cs", sourceBundle: frozen!.sourceBundle }),
      ).rejects.toThrow(/inactive|disabled/i);
    } finally {
      await index.close();
    }
  });

  test("freezeScript enforces scriptPodMemberBounds, filters non-compiler files, and scriptMemberFacts keeps exact source evidence", async () => {
    const manifest = JSON.stringify({
      schemaVersion: 2,
      id: "bounds-pod",
      name: "Bounds",
      version: "1.0.0",
      entrypoints: [{ sourcePath: "src/Run.csx" }],
    });
    const runCsx = 'WriteLine("run");';
    const otherCsx = 'WriteLine("other");';
    const helperCs = "public static class Helper {}";

    const frozen = await freezeScript({
      sourcePath: "src/Run.csx",
      podDirectory: "/abs/pods/bounds-pod",
      sourceBundle: {
        files: [
          { path: "pod.json", bytesBase64: b64(manifest) },
          { path: "src/Run.csx", bytesBase64: b64(runCsx) },
          { path: "src/Other.csx", bytesBase64: b64(otherCsx) },
          { path: "src/Helper.cs", bytesBase64: b64(helperCs) },
          { path: "README.md", bytesBase64: b64("not a compiler input") },
        ],
      },
    });
    expect(frozen?.podDirectory).toBe("/abs/pods/bounds-pod");
    expect(frozen?.sourceBundle.files.map((f) => f.path)).toEqual([
      "pod.json",
      "src/Run.csx",
      "src/Other.csx",
      "src/Helper.cs",
    ]);

    const facts = scriptMemberFacts("bounds-pod", frozen!.sourceBundle.files, "src\\Run.csx");
    expect(facts).toEqual([
      { kind: "member", probe: { pod: "bounds-pod", path: "pod.json" }, expected: sha(manifest) },
      { kind: "member", probe: { pod: "bounds-pod", path: "src/Run.csx" }, expected: sha(runCsx) },
      {
        kind: "member",
        probe: { pod: "bounds-pod", path: "src/Helper.cs" },
        expected: sha(helperCs),
      },
    ]);

    await expect(
      freezeScript({
        sourcePath: "src/Run.csx",
        sourceBundle: {
          files: [
            { path: "src/Run.csx", bytesBase64: b64(runCsx) },
            { path: "src/run.csx", bytesBase64: b64(runCsx) },
          ],
        },
      }),
    ).rejects.toThrow(/Duplicate Pod path/);
    await expect(
      freezeScript({
        sourcePath: "src/Run.csx",
        sourceBundle: { files: [{ path: ".env", bytesBase64: b64("SECRET=1") }] },
      }),
    ).rejects.toThrow(/Invalid captured Pod member/);

    const tooMany = Array.from({ length: scriptPodMemberBounds.maxFileCount + 1 }, (_, i) => ({
      path: `src/F${i}.cs`,
      bytesBase64: "",
    }));
    await expect(
      freezeScript({ sourcePath: "src/F0.cs", sourceBundle: { files: tooMany } }),
    ).rejects.toThrow(/file count/i);
  });

  test("requireScriptSuccess distinguishes Succeeded, Cancelled, and error diagnostics", () => {
    expect(() => requireScriptSuccess({ status: "Succeeded" })).not.toThrow();
    try {
      requireScriptSuccess({
        status: "Cancelled",
        diagnostics: [{ severity: "Error", message: "Stopped by caller\nstack line" }],
      });
      expect.unreachable("Expected Cancelled to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(Refused);
      expect((error as Refused).problem).toBe("script.cancelled");
      expect((error as Refused).status).toBe(499);
    }
    try {
      requireScriptSuccess({
        status: "RuntimeFailed",
        diagnostics: [{ severity: "Error", message: "Diameter changed\nat Heal.Execute()" }],
      });
      expect.unreachable("Expected RuntimeFailed to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(Refused);
      expect((error as Refused).problem).toBe("script.failed");
      expect((error as Refused).status).toBe(422);
      expect((error as Refused).message).toBe("Script execution RuntimeFailed: Diameter changed");
    }
  });

  test("real in-process Host + SQLite + RevitTransport: caller suppressDialogs stamping, captured podDirectory, model probes, replay id, and stale opening refusal", async () => {
    const DOC_KEY: DocumentKey = documentKeySchema.parse("doc-opscript-host");
    const DOC_FENCE = { incarnationId: "inc-opscript", openId: "open-opscript-1", keyEpoch: 1 };
    const SESSION_ID = "revit-opscript-session";

    const isolatedRoot = makeIsolatedTempDir(join(tmpdir(), "pe-opscript-host-"));
    cleanup.push(isolatedRoot);
    const stateDir = join(isolatedRoot, "state");
    const userHome = join(isolatedRoot, "user-home");
    const firmHome = join(isolatedRoot, "shared-drive", "Software", "Pe.Tools");
    const podsRoot = join(userHome, "Pods");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(podsRoot, { recursive: true });
    mkdirSync(firmHome, { recursive: true });

    // Seed real shipped Hydronic Pod and a model-probed Pod on disk.
    await cp(join(repoRoot, "examples", "pods", "hydronic"), join(podsRoot, "hydronic"), {
      recursive: true,
    });
    await mkdir(join(podsRoot, "probe-pod", "src"), { recursive: true });
    await writeFile(
      join(podsRoot, "probe-pod", "pod.json"),
      JSON.stringify({
        schemaVersion: 2,
        id: "probe-pod",
        name: "Probe Pod",
        version: "1.0.0",
        entrypoints: [{ sourcePath: "src/Run.cs", name: "Run" }],
        for: { title: "Snowdon", probes: [{ elementId: 42, uniqueId: "uid-42" }] },
      }),
    );
    await writeFile(
      join(podsRoot, "probe-pod", "src", "Run.cs"),
      "public sealed class Run : PeScriptContainer { public override void Execute() => Result(new { ok = true }); }\n",
    );

    process.env.PE_TOOLS_PRODUCT_HOME = userHome;
    process.env.PE_TOOLS_SHARED_ROOT = firmHome;

    const baseOwnership = resolveDesktopHostConfig();
    const hostOwnership = {
      ...baseOwnership,
      rootPath: stateDir,
      stateTree: () => stateTree(stateDir),
    };
    const scope = Scope.makeUnsafe();
    const server = createServer();
    let port = 0;
    const handle = Deferred.makeUnsafe<ServiceHostHandle>();
    const readRuntime: DesktopReadRuntime = {};
    const dbPath = desktopPeDbPath(hostOwnership);
    const sseQueue = await settle(Queue.unbounded<string>());
    await settle(
      Queue.offer(
        sseQueue,
        JSON.stringify({
          incarnationId: DOC_FENCE.incarnationId,
          seq: 0,
          documents: [
            {
              openId: DOC_FENCE.openId,
              key: DOC_KEY,
              source: DOC_KEY,
              fence: DOC_FENCE,
              title: "Snowdon.rvt",
              path: "/models/Snowdon.rvt",
              isActive: true,
              isFamilyDocument: false,
              changeRevision: 1,
              projectHome: null,
            },
          ],
        }),
      ),
    );

    const sessionRef: RevitSessionRef = {
      sessionId: SESSION_ID,
      process: { id: process.pid, startUtcUnixMs: 1_700_000_000_000, instanceId: "inst-opscript" },
      year: 2026,
      sdkSessionId: "sdk-opscript",
      buildStamp: "opscript-test",
      selector: {
        lane: "dev",
        serviceName: "opscript-test",
        sourceRoot: null,
        installedRoot: null,
      },
    };

    let probeMatches = false;
    let mutateProbePodOnProbe = false;
    let dropProbeResponse = false;
    const settledProbes = new Map<string, Record<string, unknown>>();
    const dispatched: Array<{ key: string; requestId: string; body: Record<string, unknown> }> = [];

    const transportLayer = Layer.succeed(
      RevitTransport,
      RevitTransport.of({
        roster: Stream.make({ sessions: [sessionRef], complete: true }).pipe(
          Stream.concat(Stream.never),
        ),
        events: () => Stream.fromQueue(sseQueue),
        exchange: (_sessionId: string, request: WireRequest) => {
          if (request.method === "GET" && request.path.startsWith("/op/")) {
            if (dropProbeResponse) {
              return Effect.succeed({ status: 503, body: new Uint8Array() });
            }
            const id = request.path.slice("/op/".length);
            const settled = settledProbes.get(id);
            return Effect.succeed(
              settled
                ? jsonReply(settled)
                : jsonReply(
                    {
                      requestId: id,
                      key: "revit.detail.elements",
                      verdict: "refused",
                      code: "UnknownRequest",
                      message: "Unknown request",
                    },
                    404,
                  ),
            );
          }
          const raw = request.body ? (JSON.parse(request.body) as Record<string, unknown>) : {};
          const opKey = String(raw.key ?? raw.operationKey ?? "");
          const requestId = String(raw.requestId ?? randomUUID());
          const opBody = ((raw.body ?? raw.request) as Record<string, unknown> | undefined) ?? {};
          if (opKey !== "host.ops.catalog") {
            dispatched.push({ key: opKey, requestId, body: opBody });
          }
          if (opKey === "host.ops.catalog") {
            return Effect.succeed(
              jsonReply({
                requestId,
                key: opKey,
                verdict: "ok",
                result: {
                  hostContractVersion: HOST_CONTRACT_VERSION,
                  keys: ["host.ops.catalog", "scripting.execute", "revit.detail.elements"],
                },
              }),
            );
          }
          if (opKey === "revit.detail.elements") {
            const replyPayload = {
              requestId,
              key: opKey,
              verdict: "ok",
              result: {
                documentTitle: probeMatches ? "Snowdon.rvt" : "WrongModel.rvt",
                entries: [
                  {
                    elementId: 42,
                    elementUniqueId: probeMatches ? "uid-42" : "uid-wrong",
                  },
                ],
              },
            };
            settledProbes.set(requestId, replyPayload);
            if (dropProbeResponse) {
              return Effect.succeed({ status: 503, body: new Uint8Array() });
            }
            if (mutateProbePodOnProbe) {
              mutateProbePodOnProbe = false;
              return Effect.promise(async () => {
                await writeFile(
                  join(podsRoot, "probe-pod", "src", "Run.cs"),
                  'WriteLine("mutated-after-bind");\n',
                );
                return jsonReply(replyPayload);
              });
            }
            return Effect.succeed(jsonReply(replyPayload));
          }
          if (opKey === "scripting.execute") {
            return Effect.succeed(
              jsonReply({
                requestId,
                key: opKey,
                verdict: "ok",
                result: {
                  status: "Succeeded",
                  output: "ok",
                  diagnostics: [],
                  revitVersion: "2026",
                  targetFramework: "net8.0-windows",
                  executionId: requestId,
                  data: { rows: [{ elementId: 101, uniqueId: "pipe-1", before: 25, after: 32 }] },
                },
              }),
            );
          }
          return Effect.succeed(jsonReply({ requestId, key: opKey, verdict: "ok", result: {} }));
        },
      }),
    );

    const coreLayer = desktopHostLayer(hostOwnership, {
      readRuntime,
      ports: {
        authorityDb: { path: dbPath },
        cacheDb: { path: join(stateDir, "cache.db") },
        blobs: { rootDir: join(stateDir, "blobs") },
        revitTransportLayer: transportLayer,
        principalVerifier: { port: () => port },
      },
    });
    const { routes, services } = makePeAppLayer(
      {
        config: hostOwnership,
        coreLayer,
        readRuntime,
        capabilities: { ...toDesktopCapabilities(hostOwnership), revit: true },
        lifecycle: { handle },
        webRoot: isolatedRoot,
      },
      () => port,
    );
    const fullServices = services.pipe(
      Layer.provideMerge(Layer.mergeAll(NodeHttpServer.layerHttpServices, coreLayer)),
    );
    const serviceContext = await settle(Layer.build(fullServices).pipe(Scope.provide(scope)));
    const serviceLayer = Layer.succeedContext(serviceContext);
    const httpEffect = await settle(
      HttpRouter.toHttpEffect(routes.pipe(Layer.provide(serviceLayer))).pipe(Scope.provide(scope)),
    );
    const handler = await settle(
      NodeHttpServer.makeHandler(httpEffect, { scope }).pipe(Effect.provide(serviceLayer)),
    );
    server.on("request", (req, res) => handler(req, res));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    port = addr && typeof addr !== "string" ? addr.port : 0;

    const claimed = await serviceCredentials.claimServiceHost(productRoot(baseOwnership), {
      name: hostOwnership.serviceName,
      port,
      version: "0.0.0-test",
      lane: hostOwnership.lane,
      sourceRoot: hostOwnership.sourceRoot ?? undefined,
      executablePath: process.execPath,
      shutdown: hostProcessIdentity.shutdownPath,
      health: hostProcessIdentity.healthPath,
      policy: { evicts: [] },
    });
    if (!claimed.claimed) throw new Error("Failed to claim test service host");
    Deferred.doneUnsafe(handle, Effect.succeed(claimed.handle));

    const fleet = Context.get(serviceContext, RevitFleet);
    const journal = Context.get(serviceContext, ActionJournal);
    const runs = Context.get(serviceContext, RunRegistry);
    await settle(runs.open({ thread: "thread-opscript", turn: "turn-1" }, [], false));
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const roster = await settle(fleet.roster);
      if (roster.documents.some((d) => d.act.key === DOC_KEY)) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const baseUrl = `http://127.0.0.1:${port}`;
    const humanCtx = mintContext({ kind: "human", via: "local" });
    const peaCtx = mintContext({
      kind: "pea",
      context: "ctx-opscript",
      thread: "thread-opscript",
      run: { thread: "thread-opscript", turn: "turn-1" },
    });

    const postAction = async (
      ctxToken: ReturnType<typeof mintContext>,
      id: string,
      input: Record<string, unknown>,
      fence = DOC_FENCE,
    ) =>
      rawHttp(`${baseUrl}/actions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: reveal(ctxToken),
        },
        body: JSON.stringify({
          id,
          key: "scripting.execute",
          target: { kind: "document", key: DOC_KEY, fence },
          input,
        }),
      });

    try {
      // 1. Human caller running shipped Hydronic Pod via workspaceKey -> 1 dispatch with
      //    suppressDialogs: false, exact captured podDirectory, and zero legacy stamps.
      const humanId = randomUUID();
      const humanRes = await postAction(humanCtx, humanId, {
        workspaceKey: "hydronic",
        sourcePath: "pages/sizing/Heal.cs",
      });
      expect(humanRes.status, humanRes.text).toBe(202);
      const humanReceipt = await settle(journal.wait(humanId));
      expect(humanReceipt.state).toBe("succeeded");
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]!.key).toBe("scripting.execute");
      expect(dispatched[0]!.body.suppressDialogs).toBe(false);
      expect(dispatched[0]!.body.podDirectory).toBe(join(podsRoot, "hydronic"));
      expect(dispatched[0]!.body).not.toHaveProperty("caller");
      expect(dispatched[0]!.body).not.toHaveProperty("holdOrigin");
      expect(dispatched[0]!.body).not.toHaveProperty("permissionMode");

      // 2. Same actionId + same intent replays persisted pe.db receipt with 0 new dispatches;
      //    same actionId + different input refuses 409 action.id-reused.
      const replayRes = await postAction(humanCtx, humanId, {
        workspaceKey: "hydronic",
        sourcePath: "pages/sizing/Heal.cs",
      });
      expect([200, 202], replayRes.text).toContain(replayRes.status);
      expect(dispatched).toHaveLength(1);

      const reuseRes = await postAction(humanCtx, humanId, {
        workspaceKey: "hydronic",
        sourcePath: "pages/sizing/Heal.cs",
        rollback: true,
      });
      expect(reuseRes.status, reuseRes.text).toBe(409);
      expect(reuseRes.text).toContain("action.id-reused");
      expect(dispatched).toHaveLength(1);

      // 3. Pea caller gets suppressDialogs: true (even if input tries suppressDialogs: false) and the same captured podDirectory.
      const peaId = randomUUID();
      const peaRes = await postAction(peaCtx, peaId, {
        workspaceKey: "hydronic",
        sourcePath: "pages/sizing/Heal.cs",
        suppressDialogs: false,
      });
      expect(peaRes.status, peaRes.text).toBe(202);
      const peaReceipt = await settle(journal.wait(peaId));
      expect(peaReceipt.state).toBe("succeeded");
      expect(dispatched).toHaveLength(2);
      expect(dispatched[1]!.body.suppressDialogs).toBe(true);
      expect(dispatched[1]!.body.podDirectory).toBe(join(podsRoot, "hydronic"));

      // 4. Model probe mismatch refuses before scripting.execute; matching probe runs both with distinct step IDs.
      probeMatches = false;
      const wrongProbeId = randomUUID();
      const wrongRes = await postAction(humanCtx, wrongProbeId, {
        workspaceKey: "probe-pod",
        sourcePath: "src/Run.cs",
      });
      expect(wrongRes.status, wrongRes.text).toBe(202);
      const wrongReceipt = await settle(journal.wait(wrongProbeId));
      expect(wrongReceipt.state).toBe("incomplete");
      if (wrongReceipt.state === "incomplete") {
        expect(wrongReceipt.status).toBe(409);
        expect(wrongReceipt.error).toContain("this Pod is for Snowdon");
      }
      expect(dispatched.slice(2).map((d) => d.key)).toEqual(["revit.detail.elements"]);

      probeMatches = true;
      mutateProbePodOnProbe = true;
      const rightProbeId = randomUUID();
      const rightRes = await postAction(humanCtx, rightProbeId, {
        workspaceKey: "probe-pod",
        sourcePath: "src/Run.cs",
      });
      expect(rightRes.status, rightRes.text).toBe(202);
      const rightReceipt = await settle(journal.wait(rightProbeId));
      expect(rightReceipt.state).toBe("succeeded");
      const probePair = dispatched.slice(3);
      expect(probePair.map((d) => d.key)).toEqual(["revit.detail.elements", "scripting.execute"]);
      expect(probePair[0]!.requestId).not.toBe(probePair[1]!.requestId);
      expect(probePair[1]!.body.podDirectory).toBe(join(podsRoot, "probe-pod"));
      // Cut 3 proof: mutating src/Run.cs on disk between bind and execution STILL dispatches the original sealed bytes!
      const dispatchedFiles = (
        probePair[1]!.body.sourceBundle as { files: Array<{ path: string; bytesBase64: string }> }
      ).files;
      const dispatchedRunCs = dispatchedFiles.find((f) => f.path === "src/Run.cs");
      expect(Buffer.from(dispatchedRunCs!.bytesBase64, "base64").toString("utf8")).toBe(
        "public sealed class Run : PeScriptContainer { public override void Execute() => Result(new { ok = true }); }\n",
      );

      // 4b. Cut 3 proof: inline rollback (no sourcePath / no sourceBundle) dispatches rollback: true cleanly.
      const beforeInlineRollback = dispatched.length;
      const inlineRollbackId = randomUUID();
      const inlineRes = await postAction(humanCtx, inlineRollbackId, {
        scriptContent: 'WriteLine("inline-preview");',
        rollback: true,
      });
      expect(inlineRes.status, inlineRes.text).toBe(202);
      const inlineReceipt = await settle(journal.wait(inlineRollbackId));
      expect(inlineReceipt.state).toBe("succeeded");
      expect(dispatched.slice(beforeInlineRollback)).toHaveLength(1);
      expect(dispatched[beforeInlineRollback]!.key).toBe("scripting.execute");
      expect(dispatched[beforeInlineRollback]!.body.rollback).toBe(true);
      expect(dispatched[beforeInlineRollback]!.body).not.toHaveProperty("sourceBundle");

      // 4c. Cut 3 proof: lost probe response settles via recovery without blind scripting.execute rerun!
      dropProbeResponse = true;
      const beforeLostProbe = dispatched.length;
      const lostProbeId = randomUUID();
      const lostRes = await postAction(humanCtx, lostProbeId, {
        workspaceKey: "probe-pod",
        sourcePath: "src/Run.cs",
      });
      expect(lostRes.status, lostRes.text).toBe(202);
      const unknownReceipt = await settle(journal.wait(lostProbeId));
      expect(unknownReceipt.state, JSON.stringify(unknownReceipt)).toBe("unknown");
      expect(dispatched.slice(beforeLostProbe).map((d) => d.key)).toEqual([
        "revit.detail.elements",
      ]);
      dropProbeResponse = false;
      await settle(journal.reconcile(SESSION_ID));
      const recoveredLost = await settle(journal.wait(lostProbeId));
      expect(recoveredLost.state).toBe("incomplete");
      expect(recoveredLost.steps).toHaveLength(1);
      expect(recoveredLost.steps[0]?.state).toBe("succeeded");
      expect(dispatched.slice(beforeLostProbe).map((d) => d.key)).toEqual([
        "revit.detail.elements",
      ]);

      // 5. Changed opening fence (stale openId) refuses before any RevitTransport dispatch.
      const beforeStale = dispatched.length;
      const staleRes = await postAction(
        humanCtx,
        randomUUID(),
        { workspaceKey: "hydronic", sourcePath: "pages/sizing/Heal.cs" },
        { ...DOC_FENCE, openId: "open-stale-999" },
      );
      expect(staleRes.status, staleRes.text).toBe(409);
      expect(dispatched).toHaveLength(beforeStale);
    } finally {
      retireContext(humanCtx);
      retireContext(peaCtx);
      await claimed.handle.release();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await settle(Scope.close(scope, Exit.void));
      closeSharedPeDb(dbPath);
    }
  }, 60_000);
});
