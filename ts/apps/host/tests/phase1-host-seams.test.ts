import type { ServiceHostHandle } from "@positive-energy/revit-client/pe-service-host";
import {
  ERROR_CODES,
  SSE_EVENT_TYPES,
  type SseEventEnvelope,
} from "@pe/host-contracts/pe-revit-contract";
import {
  makeOpEnvelope,
  makeSseEvent,
  makeTrackedDoc,
} from "../../../packages/host-core/tests/in-memory-layer.ts";
import { NodeHttpServer } from "@effect/platform-node";
import { ADMISSION_RESEND_HEADER, documentKeySchema } from "@pe/host-contracts/agent";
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
import { DatabaseSync } from "node:sqlite";
import { describe, expect, test } from "vite-plus/test";
import { HOST_RPC_DOCUMENT_FENCE_HEADER } from "../src/session-inventory.ts";

import { ActionJournal, RevitFleet, RevitTransport, type RevitSessionRef } from "@pe/host-core";
import { host as ducts } from "@pe/ducts-host/product";
import { host as fans } from "@pe/ducts-host/product/fans";
import { implement } from "@pe/host-internal/product";
import { ductsCoreReads } from "@pe/ducts-host";
import { bindProducts } from "../src/product-runtime.ts";
import { mkdtempSync as makeIsolatedTempDir } from "../../../tests/isolated-home/storage.ts";
import { makePeAppLayer } from "../src/app.ts";
import { desktopHostLayer } from "../src/compose.ts";
import { resolveDesktopHostConfig, toDesktopCapabilities } from "../src/desktop-config.ts";
import { makeRevitOperatorStep } from "../src/local/contributions.ts";
import type { RevitOperatorService } from "../src/local/revit-transport.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import type { DesktopReadRuntime } from "../src/reads/desktop-reads.ts";
import { settle } from "./effect-test.ts";

describe("Wave 2 Phase 1 desktop seams", () => {
  test("catalog readers require a single owner and match their declared reading", () => {
    expect(bindProducts([ducts, fans]).productReads).toContain(ductsCoreReads.catalogs);
    expect(() => bindProducts([ducts, ducts])).toThrow("Duplicate product home");
    expect(() => bindProducts([fans])).toThrow("No owner for product home");
    const readings = { ...ductsCoreReads, extra: ductsCoreReads.catalogs };
    expect(() => implement(ducts.product, { readings, commands: {} })).toThrow(
      "Undeclared host reading extra",
    );
  });

  test("pe-revit-operator StepContribution enforces pre-send document fence and requires verifier", async () => {
    const doc = {
      key: documentKeySchema.parse("doc-fence-test"),
      fence: { incarnationId: "inc-1", openId: "1", keyEpoch: 0 },
    };
    const proc = { pid: 9999, processStartUtc: "2026-12-13T00:00:00Z" };
    const noopOperator = {} as unknown as RevitOperatorService;
    let fenceChecked = 0;
    const step = makeRevitOperatorStep(noopOperator, {
      verifyDocumentFence: () => {
        fenceChecked++;
        return Effect.fail({ message: "The document key or open fence changed" });
      },
    });

    const outcome = await settle(
      step.dispatch({
        requestId: "req-fence-1",
        key: "instances.save",
        input: {
          rpc: "docs.save",
          pipeName: "pipe-1",
          params: {},
          document: doc,
          process: proc,
        },
      }),
    );
    expect(fenceChecked).toBe(1);
    expect(outcome).toEqual({ kind: "refused", message: "The document key or open fence changed" });

    const unverifiedStep = makeRevitOperatorStep(noopOperator);
    const closedOutcome = await settle(
      unverifiedStep.dispatch({
        requestId: "req-fence-missing-verifier",
        key: "instances.save",
        input: {
          rpc: "docs.save",
          pipeName: "pipe-1",
          params: {},
          document: doc,
          process: proc,
        },
      }),
    );
    expect(closedOutcome).toEqual({
      kind: "refused",
      message: "Document and process fence verification is required before running this step.",
    });
  });

  test("scripting.execute via POST /call is refused as operation.mutation, and only a refusal that proves it claims never dispatched", async () => {
    const docKey = documentKeySchema.parse("doc-ro-script-phase1");
    const docFence = { incarnationId: "inc-ro", openId: "1", keyEpoch: 0 };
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

    const trackedDoc = makeTrackedDoc({
      key: docKey,
      openIncarnationId: docFence.incarnationId,
      openSequence: 1,
      revisionSequence: 1,
      title: "ReadOnly.rvt",
      path: "/models/ReadOnly.rvt",
      isActive: true,
    });
    const sseQueue = await settle(Queue.unbounded<SseEventEnvelope>());
    await settle(
      Queue.offer(sseQueue, makeSseEvent(1, SSE_EVENT_TYPES.docOpened, trackedDoc as never)),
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
        listDocs: () => Effect.succeed([trackedDoc]),
        invokeOp: (_sessionId, req) => {
          sent.push({ key: req.opName, requestId: req.requestId, body: req.input });
          if (failNext) {
            failNext = false;
            return Effect.succeed(
              makeOpEnvelope({
                requestId: req.requestId,
                opName: req.opName,
                verdict: "failed",
                effectKnowledge: "unchanged",
                error: {
                  code: ERROR_CODES.INVALID_REQUEST,
                  message: "CS1002 syntax error",
                  retryable: false,
                },
              }),
            );
          }
          return Effect.succeed(
            makeOpEnvelope({
              requestId: req.requestId,
              opName: req.opName,
              verdict: "committed",
              effectKnowledge: "confirmed",
              result: { status: "Succeeded", output: "count=42" },
            }),
          );
        },
        getOp: (_sessionId, requestId) =>
          Effect.succeed(
            makeOpEnvelope({
              requestId,
              opName: "op.unknown",
              verdict: "rejected",
              error: { code: ERROR_CODES.OP_NOT_FOUND, message: "Unknown", retryable: false },
            }),
          ),
        cancelOp: (_sessionId, requestId) =>
          Effect.succeed({
            requestId,
            productId: "Pe.Tools",
            cancelRequested: false,
            alreadySettled: false,
          }),
      }),
    );

    const hostOwnership = resolveDesktopHostConfig();
    const isolatedStateDir = makeIsolatedTempDir(join(tmpdir(), "pe-phase1-ro-script-"));
    mkdirSync(isolatedStateDir, { recursive: true });
    const scope = Scope.makeUnsafe();
    const server = createServer();
    const ctxToken = mintContext({ kind: "human", via: "cli" });
    try {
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
        HttpRouter.toHttpEffect(routes.pipe(Layer.provide(serviceLayer))).pipe(
          Scope.provide(scope),
        ),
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

      const refusedCall = await fetch(`http://127.0.0.1:${port}/call`, {
        method: "POST",
        headers: baseHeaders(),
        body: JSON.stringify({
          key: "scripting.execute",
          request: { scriptContent: "Console.WriteLine(42);" },
        }),
      });
      const refusedText = await refusedCall.text();
      expect(refusedCall.status, refusedText).toBe(409);
      const refusedBody = JSON.parse(refusedText) as {
        error?: { code?: string; message?: string };
      };
      expect(refusedBody.error?.code, refusedText).toBe("operation.mutation");
      expect(sent.filter((s) => s.key === "scripting.execute")).toHaveLength(0);

      const refusal = async (path: string, body: object, headers: object = {}) => {
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
          method: "POST",
          headers: { ...baseHeaders(), ...headers },
          body: JSON.stringify(body),
        });
        const answer = (await response.json()) as {
          code?: string;
          error?: { code: string; details: { notDispatched?: true } };
        };
        return {
          code: answer.error?.code ?? answer.code,
          claimsUnsent:
            response.headers.get("x-pe-not-dispatched") === "1" ||
            answer.error?.details.notDispatched === true,
        };
      };
      failNext = true;
      expect(await refusal("/call", { key: "revit.catalog.loaded-families", request: {} })).toEqual(
        { code: "native.failed", claimsUnsent: false },
      );
      expect(sent.map((s) => s.key).filter((k) => k !== "project.home.get")).toEqual([
        "revit.catalog.loaded-families",
      ]);

      const staleAdmission = {
        id: "stale-admission",
        key: "scripting.execute",
        target: { kind: "document", key: docKey, fence: { ...docFence, openId: "closed" } },
        input: { scriptContent: "Console.WriteLine(42);" },
      };
      const firstSend = await refusal("/actions", staleAdmission);
      expect(firstSend.claimsUnsent, firstSend.code).toBe(true);
      expect(
        await refusal("/actions", staleAdmission, {
          [ADMISSION_RESEND_HEADER]: new Date().toISOString(),
        }),
      ).toEqual({ code: firstSend.code, claimsUnsent: false });
      expect(sent.filter((s) => s.key !== "project.home.get")).toHaveLength(1);
      expect(await settle(journal.read({ document: docKey }))).toHaveLength(0);

      const script = (scriptContent: string) => ({
        id: "0b8f3c52-6a4e-4d0f-9c1a-2f6f0d9e7a11",
        target: { kind: "document", key: docKey, fence: docFence, session: "revit-ro-session" },
        input: { scriptContent },
      });
      const admitted = await fetch(`http://127.0.0.1:${port}/actions`, {
        method: "POST",
        headers: baseHeaders(),
        body: JSON.stringify({ key: "scripting.execute", ...script("first") }),
      });
      expect(admitted.status, await admitted.text()).toBe(202);
      await expect.poll(() => sent.length).toBe(2);
      const bothDoors = async () => [
        await refusal("/actions", { key: "scripting.execute", ...script("second") }),
        await refusal("/pe/do", { key: "op:scripting.execute", ...script("second") }),
      ];
      const reused = { code: "action.id-reused", claimsUnsent: false };
      expect(await bothDoors()).toEqual([reused, reused]);

      const db = new DatabaseSync(join(isolatedStateDir, "pe.db"));
      try {
        db.exec("ALTER TABLE command RENAME TO command_away");
        const storage = { code: "journal.storage", claimsUnsent: false };
        expect(await bothDoors()).toEqual([storage, storage]);
      } finally {
        db.exec("ALTER TABLE command_away RENAME TO command");
        db.close();
      }
      expect(sent.filter((s) => s.key !== "project.home.get")).toHaveLength(2);
    } finally {
      retireContext(ctxToken);
      server.close();
      await settle(Scope.close(scope, Exit.void));
      rmSync(isolatedStateDir, { recursive: true, force: true });
    }
  });
});
