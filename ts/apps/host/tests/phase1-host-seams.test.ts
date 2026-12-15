import type { ServiceHostHandle } from "@pe/host-contracts/node/service-credentials";
/**
 * Wave 2 Phase 1 desktop seam proofs (zero mocks):
 * 1. Two independent `HomeFiles.layer` instances own isolated reader maps with duplicate validation (zero module globals).
 * 2. `makeRevitLaunchStep` pre-send exact-process/document fence refusal + `expectSession`/`keepEnvelope` reply classification.
 * 3. Consented read-only `scripting.execute` via `POST /call` runs through `journal.execute` (zero `journal.admit`), preserving caller requestId, exact document target, native body, and receipt status semantics (`succeeded` 200 & `script.failed` 409).
 */
import { NodeHttpServer } from "@effect/platform-node";
import { documentKeySchema } from "@pe/host-contracts/agent";
import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { HOST_RPC_DOCUMENT_KEY_HEADER } from "@pe/host-contracts/operation-types";
import { Context, Deferred, Effect, Exit, Layer, Queue, Scope, Stream } from "effect";
import { HttpRouter } from "effect/http";
import { once } from "node:events";
import { mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import { z } from "zod";
import { HOST_RPC_DOCUMENT_FENCE_HEADER } from "../src/session-inventory.ts";

import {
  ActionJournal,
  RequestIdentity,
  RevitFleet,
  RevitTransport,
  type RevitSessionRef,
} from "@pe/host-core";
import { HomeFiles, type DeclaredHomeReader } from "@pe/host-internal/home-files";
import { mkdtempSync as makeIsolatedTempDir } from "../../../tests/isolated-home/storage.ts";
import { makePeAppLayer } from "../src/app.ts";
import { desktopHostLayer } from "../src/compose.ts";
import { resolveDesktopHostConfig, toDesktopCapabilities } from "../src/desktop-config.ts";
import { classifyRevitCliReply, makeRevitLaunchStep } from "../src/local/contributions.ts";
import { SDK_REQUEST_ID } from "../src/local/sdk-cli-step.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import type { DesktopReadRuntime } from "../src/reads/desktop-reads.ts";
import { settle } from "./effect-test.ts";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";

const makeReader = (name: string, tag: string): DeclaredHomeReader => ({
  name,
  directory: name,
  schema: z.object({ tag: z.string() }),
  read: async () => ({ tag }),
});

describe("Wave 2 Phase 1 desktop seams", () => {
  test("HomeFiles.layer owns per-instance reader maps: two independent instances never leak or collide, and duplicates throw", async () => {
    const layerA = HomeFiles.layer({
      firm: null,
      homes: () => [],
      readers: {
        catalogs: makeReader("catalogs", "from-host-A"),
        onlyA: makeReader("onlyA", "secret-A"),
      },
    });
    const layerB = HomeFiles.layer({
      firm: null,
      homes: () => [],
      readers: {
        catalogs: makeReader("catalogs", "from-host-B"),
        onlyB: makeReader("onlyB", "secret-B"),
      },
    });

    const [aCat, bCat, aOwn, bOwn] = await Promise.all([
      settle(
        Effect.flatMap(HomeFiles, (f) => f.home("catalogs", null)).pipe(Effect.provide(layerA)),
      ),
      settle(
        Effect.flatMap(HomeFiles, (f) => f.home("catalogs", null)).pipe(Effect.provide(layerB)),
      ),
      settle(Effect.flatMap(HomeFiles, (f) => f.home("onlyA", null)).pipe(Effect.provide(layerA))),
      settle(Effect.flatMap(HomeFiles, (f) => f.home("onlyB", null)).pipe(Effect.provide(layerB))),
    ]);
    expect(aCat).toEqual({ tag: "from-host-A" });
    expect(bCat).toEqual({ tag: "from-host-B" });
    expect(aOwn).toEqual({ tag: "secret-A" });
    expect(bOwn).toEqual({ tag: "secret-B" });

    // Host A cannot see Host B's reader and vice versa.
    await expect(
      settle(Effect.flatMap(HomeFiles, (f) => f.home("onlyB", null)).pipe(Effect.provide(layerA))),
    ).rejects.toThrow("Home 'onlyB' has no reader on this host");
    await expect(
      settle(Effect.flatMap(HomeFiles, (f) => f.home("onlyA", null)).pipe(Effect.provide(layerB))),
    ).rejects.toThrow("Home 'onlyA' has no reader on this host");

    // Duplicate reader keys fail fast on layer construction.
    expect(() =>
      HomeFiles.layer({
        firm: null,
        homes: () => [],
        readers: [
          ["dup", makeReader("dup", "1")],
          ["dup", makeReader("dup", "2")],
        ],
      }),
    ).toThrow("Home 'dup' already has a reader");
  });

  test("pe-revit-cli StepContribution enforces pre-send document fence and preserves expectSession/keepEnvelope classification", async () => {
    const doc = {
      key: documentKeySchema.parse("doc-fence-test"),
      fence: { incarnationId: "inc-1", openId: "open-1", keyEpoch: 1 },
    };
    const proc = { pid: 9999, processStartUtc: "2026-12-13T00:00:00Z" };
    let fenceChecked = 0;
    const step = makeRevitLaunchStep(
      "pe-revit-cli",
      {
        lane: "dev",
        sourceRoot: "/nonexistent-must-not-spawn",
        revitState: { kind: "machine" },
      },
      {
        verifyDocumentFence: () => {
          fenceChecked++;
          return Effect.fail({ message: "The document key or open fence changed" });
        },
      },
    );

    const outcome = await settle(
      step.dispatch({
        requestId: "req-fence-1",
        key: "instances.save",
        input: {
          argv: ["doc", "save", "--request-id", SDK_REQUEST_ID],
          document: doc,
          process: proc,
        },
      }),
    );
    expect(fenceChecked).toBe(1);
    expect(outcome).toEqual({ kind: "refused", message: "The document key or open fence changed" });

    // W2-C1-SDK-FENCE: default options (no verifyDocumentFence) MUST fail closed before spawning!
    const unverifiedStep = makeRevitLaunchStep("pe-revit-cli", {
      lane: "dev",
      sourceRoot: "/nonexistent-must-not-spawn",
      revitState: { kind: "machine" },
    });
    const closedOutcome = await settle(
      unverifiedStep.dispatch({
        requestId: "req-fence-missing-verifier",
        key: "instances.save",
        input: {
          argv: ["doc", "save", "--request-id", SDK_REQUEST_ID],
          document: doc,
          process: proc,
        },
      }),
    );
    expect(closedOutcome).toEqual({
      kind: "refused",
      message: "Document and process fence verification is required before running pe-revit.",
    });

    // Reusable SDK reply classifier honors `keepEnvelope` and `expectSession: "absent"`.
    const rawArgv = ["session", "start", "--year", "2026", "--request-id", SDK_REQUEST_ID];
    const args = ["session", "start", "--year", "2026", "--request-id", "req-1"];
    const okEnvelope = {
      exitCode: 0,
      diagnostics: [],
      result: { state: "ok", requestId: "req-1", session: { id: "s1" } },
    };
    expect(
      classifyRevitCliReply(rawArgv, args, "req-1", okEnvelope, { keepEnvelope: true }),
    ).toEqual({ kind: "succeeded", result: okEnvelope });
    expect(
      classifyRevitCliReply(
        rawArgv,
        args,
        "req-1",
        {
          exitCode: 1,
          diagnostics: [{ code: "op.stale-expectation", detail: "session exists" }],
          result: { state: "refused", requestId: "req-1" },
        },
        { expectSession: "absent" },
      ),
    ).toMatchObject({
      kind: "refused",
      message: expect.stringContaining("Revit 2026 already has a session"),
    });
  });

  test("Consented read-only scripting.execute via POST /call runs through journal.execute (200 succeeded & 409 script.failed)", async () => {
    const encoder = new TextEncoder();
    const docKey = documentKeySchema.parse("doc-ro-script-phase1");
    const docFence = { incarnationId: "inc-ro", openId: "open-ro-1", keyEpoch: 1 };
    const sessionRef: RevitSessionRef = {
      sessionId: "revit-ro-session",
      process: { id: process.pid, startUtcUnixMs: 1_700_000_000_000, instanceId: "inst-ro" },
      year: 2026,
      sdkSessionId: "sdk-ro",
      buildStamp: "phase1",
      selector: { lane: "dev", serviceName: "phase1", sourceRoot: null, installedRoot: null },
    };
    const sent: Array<{
      readonly key: string;
      readonly requestId: string;
      readonly body: unknown;
    }> = [];
    let failNext = false;

    const sseQueue = await settle(Queue.unbounded<string>());
    await settle(
      Queue.offer(
        sseQueue,
        JSON.stringify({
          incarnationId: docFence.incarnationId,
          seq: 1,
          documents: [
            {
              openId: docFence.openId,
              key: docKey,
              fence: docFence,
              title: "ReadOnly.rvt",
              path: "/models/ReadOnly.rvt",
              isActive: true,
              isFamilyDocument: false,
              changeRevision: 1,
              projectHome: null,
            },
          ],
        }),
      ),
    );
    const rosterQueue = await settle(
      Queue.unbounded<{
        readonly sessions: ReadonlyArray<RevitSessionRef>;
        readonly complete: true;
      }>(),
    );
    await settle(Queue.offer(rosterQueue, { sessions: [sessionRef], complete: true }));
    const transportLayer = Layer.succeed(
      RevitTransport,
      RevitTransport.of({
        roster: Stream.fromQueue(rosterQueue),
        events: () => Stream.fromQueue(sseQueue),
        exchange: (_sessionId, req) => {
          const parsed = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {};
          const requestId = String(parsed.requestId ?? "");
          const key = String(parsed.key ?? "");
          sent.push({ key, requestId, body: parsed.body });
          if (failNext) {
            failNext = false;
            return Effect.succeed({
              status: 422,
              body: encoder.encode(
                JSON.stringify({
                  requestId,
                  key,
                  verdict: "failed",
                  error: { code: "script.compile", message: "CS1002 syntax error" },
                }),
              ),
            });
          }
          return Effect.succeed({
            status: 200,
            body: encoder.encode(
              JSON.stringify({
                requestId,
                key,
                verdict: "ok",
                result: { status: "Succeeded", output: "count=42" },
              }),
            ),
          });
        },
      }),
    );

    const hostOwnership = resolveDesktopHostConfig();
    const isolatedStateDir = makeIsolatedTempDir(join(tmpdir(), "pe-phase1-ro-script-"));
    mkdirSync(isolatedStateDir, { recursive: true });
    const scope = Scope.makeUnsafe();
    const server = createServer();
    const ctxToken = mintContext({ kind: "human", via: "cli" });
    // Teardown runs after the checks, always, and vitest reports its failure beside theirs.
    onTestFinished(async () => {
      retireContext(ctxToken);
      server.close();
      await settle(Scope.close(scope, Exit.void));
      // The authority layer borrows the process-shared pe.db; whoever boots the host closes it
      // (as `plugin.ts` does). Its open handles otherwise pin the directory on Windows.
      closeSharedPeDb(join(isolatedStateDir, "pe.db"));
      rmSync(isolatedStateDir, { recursive: true, force: true });
    });
    let port = 0;
    const handle = Deferred.makeUnsafe<ServiceHostHandle>();
    const readRuntime: DesktopReadRuntime = {};
    const coreLayer = desktopHostLayer(hostOwnership, {
      readRuntime,
      ports: {
        authorityDb: { path: join(isolatedStateDir, "pe.db") },
        cacheDb: { path: join(isolatedStateDir, "cache.db") },
        blobs: { rootDir: join(isolatedStateDir, "blobs") },
        revitTransportLayer: transportLayer,
        principalVerifier: {
          port: () => port,
          authenticateRequest: async () => ({ kind: "authenticated", role: "owner" }),
        },
      },
    });
    const { routes, services } = makePeAppLayer(
      {
        config: hostOwnership,
        coreLayer,
        readRuntime,
        capabilities: toDesktopCapabilities(hostOwnership),
        lifecycle: { handle },
        webRoot: null,
      },
      () => port,
    );
    const fullServices = services.pipe(
      Layer.provideMerge(Layer.mergeAll(NodeHttpServer.layerHttpServices, coreLayer)),
    );
    const serviceContext = await settle(Layer.build(fullServices).pipe(Scope.provide(scope)));
    const fleet = Context.get(serviceContext, RevitFleet);
    const journal = Context.get(serviceContext, ActionJournal);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const r = await settle(fleet.roster);
      if (r.documents.length === 1) break;
      await new Promise((res) => setTimeout(res, 15));
    }
    const serviceLayer = Layer.succeedContext(serviceContext);
    const httpEffect = await settle(
      HttpRouter.toHttpEffect(routes.pipe(Layer.provide(serviceLayer))).pipe(Scope.provide(scope)),
    );
    const handler = await settle(
      NodeHttpServer.makeHandler(httpEffect, { scope }).pipe(Effect.provide(serviceLayer)),
    );
    server.on("request", handler);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    port = address.port;

    const baseHeaders = () => ({
      "content-type": "application/json",
      [HOST_CONTEXT_HEADER]: reveal(ctxToken),
      [HOST_RUNTIME_SERVICE_HEADER]: hostOwnership.serviceName,
      [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(docKey),
      [HOST_RPC_DOCUMENT_FENCE_HEADER]: encodeURIComponent(JSON.stringify(docFence)),
    });

    const okRes = await fetch(`http://127.0.0.1:${port}/call`, {
      method: "POST",
      headers: baseHeaders(),
      body: JSON.stringify({
        key: "scripting.execute",
        request: { source: "Console.WriteLine(42);", permissionMode: "ReadOnly" },
      }),
    });
    const okText = await okRes.text();
    expect(okRes.status, okText).toBe(200);
    expect(JSON.parse(okText)).toEqual({ status: "Succeeded", output: "count=42" });
    expect(sent[0]?.key).toBe("scripting.execute");
    expect(sent[0]?.body).toEqual({
      source: "Console.WriteLine(42);",
      permissionMode: "ReadOnly",
    });

    const readAll = () =>
      settle(
        journal.read({ document: docKey }).pipe(
          Effect.provideService(RequestIdentity, {
            requestId: "read-1",
            caller: { kind: "human", via: "cli" },
            readOnly: true,
          }),
        ),
      );
    const afterOk = await readAll();
    expect(afterOk).toHaveLength(1);
    expect(afterOk[0]).toMatchObject({
      key: "scripting.execute",
      state: "succeeded",
      target: { kind: "document", key: docKey, session: "revit-ro-session" },
    });

    failNext = true;
    const failRes = await fetch(`http://127.0.0.1:${port}/call`, {
      method: "POST",
      headers: baseHeaders(),
      body: JSON.stringify({
        key: "scripting.execute",
        request: { source: "bad syntax", permissionMode: "ReadOnly" },
      }),
    });
    const failText = await failRes.text();
    expect(failRes.status, failText).toBe(409);
    const failBody = JSON.parse(failText) as {
      error?: { code?: string; message?: string };
    };
    expect(failBody.error?.code, failText).toBe("script.failed");
    const afterFail = await readAll();
    const failedReceipt = afterFail.find((r) => r.state === "failed");
    expect(failedReceipt).toBeDefined();
    expect(failBody.error?.message).toContain(failedReceipt!.id);
  });
});
