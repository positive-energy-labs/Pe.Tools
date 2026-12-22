import {
  HOST_CONTEXT_HEADER,
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
  HOST_RUNTIME_SERVICE_HEADER,
  HOST_RUNTIME_SERVICE_QUERY,
  PE_MCP_PATH,
} from "@pe/host-contracts/contracts";
import { HOST_CONTRACT_VERSION } from "../src/build-stamp.ts";
import type { ServiceHostHandle } from "@pe/host-contracts/node/service-credentials";
/**
 * Zero-mock live-integrity witnesses for Wave 5 Priority-0 regressions D-005 through D-009:
 * - D-005: Pea MCP `POST /pe/mcp` -> `pe_do` (`op:scripting.execute`, no pre-filled `documentFence`)
 *   resolves the target document through the caller-bound in-process Host `Do`
 *   with zero loopback `127.0.0.1` HTTP calls (observed on Undici’s request channel),
 *   dispatches to `FakeRevitTransport`,
 *   records a `succeeded` receipt in `pe.db` with `caller.kind === "pea"` and exact `thread:turn`,
 *   and refuses a read-only `client`-initiated Pea turn.
 * - D-006: `ActionJournal` `stepRunner` ownership through `toCoreCommand`:
 *   (1) Receipt Stop (live or History) and `RunRegistry.stop` (Pea turn) abort an in-flight Revit
 *       mutation by delivering `POST /op/<requestId>/cancel` for the exact in-flight `requestId`
 *       to `FakeRevitTransport`, preventing the mutation from landing, persisting `op_attempt`,
 *       and settling `cancelled` with `steps.length >= 1`.
 *   (2) Succeeded document-writing desktop command records `steps.length >= 1` (`kind: "native"`)
 *       and automatically triggers an `afterWrite` `CheckpointHistory` point (`reason.kind === "write"`).
 * - D-007: (a) `RevitRead.native` returns a real deterministic non-null observation `version` so
 *   `POST /pe/reads/value` `fans.calc` succeeds `200` (never failing with "Ducts read did not return
 *   an observation version"); (b) `deps.nativeRead` is wired into desktop `CommandDependencies` so
 *   `sheet.plan` and `sheet.apply` preparation invoke `nativeRead.read` cleanly against
 *   `FakeRevitTransport` (never failing with "Ducts preparation requires the root native Read capability").
 * - D-008: `POST /pe/reads/value` `{ read: "host.resource", args: { kind: "inventory" } }` decodes
 *   cleanly through `Schema.decodeUnknownSync(bridgeSessionsListSchema)` (the exact decoder
 *   `environment-state.ts` uses) with `sessions.length === 1`, `connected === true`, and exact
 *   `openDocuments` key, title, and fence.
 * - D-009: Browser-shaped `GET /feed?peRuntimeService=<service>` (with `Origin`, NO
 *   `x-pe-runtime-service` header) returns `200 text/event-stream` and delivers an initial SSE frame;
 *   missing `peRuntimeService` refuses `403 runtime.owner-missing`; wrong `peRuntimeService` refuses
 *   `403 runtime.owner-mismatch`.
 * - D-015: the capability catalogue reads Revit's `Internal = true` command list with
 *   `via: "route:capabilities.find"` past a gate that mirrors `OpCallGate.Require`, while a direct
 *   `POST /call` for the same op sends no `via` and is refused.
 */
import { NodeHttpServer } from "@effect/platform-node";
import {
  workTimelineSchema,
  actionReceiptSchema,
  bindWork,
  capabilityCatalogSchema,
  documentKeySchema,
  subjectCode,
  uniqueIdSchema,
  type ActionReceipt,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import { workAuthor } from "@pe/host-core/identity";
import { feedDep, feedFactSchema, staleUnder } from "@pe/host-contracts/agent/feed";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, request as nodeHttpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { snapshot as ductSliceSnapshot } from "../../../products/ducts/domain/src/test-fixture.ts";
import { readFeedUntil } from "./feed-test.ts";

import { reveal } from "@pe/host-contracts/credential-read";
import { bridgeSessionsListSchema } from "@pe/host-contracts/operation-types";

import { stateTree } from "@pe/host-contracts/node/service-identity";
import {
  ActionJournal,
  CheckpointHistory,
  HomeRead,
  HomesService,
  IN_PROC_BASE_URL,
  RevitFleet,
  RevitRead,
  RevitTransport,
  RunRegistry,
  writer,
  type RevitSessionRef,
  type WireRequest,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { closeSharedPeDb, openPeDb } from "@pe/host-internal/sqlite";
import { SaveAsOccupied } from "@pe/runtime";
import { Context, Deferred, Effect, Exit, Layer, Queue, Schema, Scope, Stream } from "effect";
import { HttpRouter } from "effect/http";
import { describe, expect, test } from "vite-plus/test";
import { mkdtempSync as makeIsolatedTempDir } from "../../../tests/isolated-home/storage.ts";
import { makePeAppLayer } from "../src/app.ts";
import { desktopHostLayer } from "../src/compose.ts";
import {
  desktopPeDbPath,
  resolveDesktopHostConfig,
  toDesktopCapabilities,
} from "../src/desktop-config.ts";
import type { T3McpSession } from "../src/local/plugin-types.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { type DesktopReadRuntime } from "../src/reads/desktop-reads.ts";
import { settle } from "./effect-test.ts";

/** A local person's admitted identity, as the door mints it per request. */
const localWriter = (runs: RunRegistry["Service"]) =>
  settle(
    writer({
      requestId: randomUUID(),
      caller: { kind: "human" as const, via: "local" as const },
      readOnly: false,
    }).pipe(Effect.provideService(RunRegistry, runs)),
  );

const DOC_KEY: DocumentKey = documentKeySchema.parse("doc-w5-live-integrity");
const DOC_FENCE = { incarnationId: "inc-w5-live", openId: "open-w5-1", keyEpoch: 1 };
const SESSION_ID = "revit-w5-session";
const encoder = new TextEncoder();

const makeSessionRef = (): RevitSessionRef => ({
  sessionId: SESSION_ID,
  process: {
    id: process.pid,
    startUtcUnixMs: 1_700_000_000_000,
    instanceId: "inst-w5",
  },
  year: 2026,
  sdkSessionId: "sdk-w5",
  buildStamp: "w5-test",
  selector: { lane: "dev", serviceName: "w5-test", sourceRoot: null, installedRoot: null },
});

type TestWireReply = { readonly status: number; readonly body: Uint8Array };
type ExchangeFn = (
  sessionId: string,
  request: WireRequest,
) => Effect.Effect<TestWireReply> | TestWireReply;

const jsonReply = (payload: unknown, status = 200): TestWireReply => ({
  status,
  body: encoder.encode(JSON.stringify(payload)),
});

/** Send the test request over Node HTTP so Undici diagnostics observe the host alone. */
function rawHttp(
  url: string,
  options: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  } = {},
): Promise<{
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly text: string;
}> {
  return new Promise((resolve, reject) => {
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
        res.on("end", () => {
          const headers: Record<string, string> = {};
          for (const [key, value] of Object.entries(res.headers)) {
            if (typeof value === "string") headers[key.toLowerCase()] = value;
            else if (Array.isArray(value)) headers[key.toLowerCase()] = value.join(", ");
          }
          resolve({
            status: res.statusCode ?? 0,
            headers,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

/** Open an SSE stream via raw Node HTTP, resolve on headers + first data/comment chunk, then abort cleanly. */
function probeSse(
  url: string,
  headers: Record<string, string>,
): Promise<{ readonly status: number; readonly contentType: string; readonly firstChunk: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = nodeHttpRequest(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        headers,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const contentType = String(res.headers["content-type"] ?? "");
        let buf = "";
        const done = () => {
          req.destroy();
          resolve({ status, contentType, firstChunk: buf });
        };
        res.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          if (status !== 200 || buf.includes("\n")) done();
        });
        res.on("end", done);
        res.on("error", () => done());
      },
    );
    req.on("error", reject);
    req.end();
  });
}

const makeFakeRevitTransport = (exchangeFn: ExchangeFn, sseQueue: Queue.Queue<string>) => {
  const sessionRef = makeSessionRef();
  return Layer.succeed(
    RevitTransport,
    RevitTransport.of({
      roster: Stream.make({ sessions: [sessionRef], complete: true }).pipe(
        Stream.concat(Stream.never),
      ),
      events: () => Stream.fromQueue(sseQueue),
      exchange: (sessionId, request) => {
        const res = exchangeFn(sessionId, request);
        return Effect.isEffect(res) ? res : Effect.succeed(res);
      },
    }),
  );
};

async function bootLiveHost(options: {
  readonly exchange: ExchangeFn;
  readonly mcpSessions?: ReadonlyMap<string, T3McpSession>;
  readonly settingsFixture?: "readable-user" | "denied-user";
}) {
  const isolatedRoot = makeIsolatedTempDir(join(tmpdir(), "pe-w5-d005-d009-"));
  const stateDir = join(isolatedRoot, "state");
  const userHome = join(isolatedRoot, "user-home");
  const firmHome = join(isolatedRoot, "shared-drive", "Software", "Pe.Tools");
  const projectPointer = "Hospital";
  const projectHome = join(isolatedRoot, "shared-drive", projectPointer, "Pe.Tools");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(userHome, { recursive: true });
  mkdirSync(firmHome, { recursive: true });
  if (options.settingsFixture) {
    for (const [home, settings] of [
      [firmHome, { designFriction: 0.08 }],
      [projectHome, {}],
      [userHome, options.settingsFixture === "denied-user" ? { designFriction: 0.23 } : {}],
    ] as const) {
      mkdirSync(join(home, "Settings"), { recursive: true });
      writeFileSync(join(home, "Settings", "ducts.json"), JSON.stringify(settings));
    }
    if (options.settingsFixture === "denied-user")
      chmodSync(join(userHome, "Settings", "ducts.json"), 0o000);
  }

  const prevProductHome = process.env.PE_TOOLS_PRODUCT_HOME;
  const prevSharedRoot = process.env.PE_TOOLS_SHARED_ROOT;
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
  const resolveMcpSession = options.mcpSessions
    ? async (bearer: string) => options.mcpSessions!.get(bearer)
    : undefined;

  const sseQueue = await settle(Queue.unbounded<string>());
  let sseSeq = 0;
  const makeDocEventFrame = (changeRevision: number, event?: string) =>
    JSON.stringify({
      ...(event ? { event } : {}),
      incarnationId: DOC_FENCE.incarnationId,
      seq: sseSeq,
      documents: [
        {
          openId: DOC_FENCE.openId,
          key: DOC_KEY,
          source: DOC_KEY,
          fence: DOC_FENCE,
          title: "Hospital.rvt",
          path: "/models/Hospital.rvt",
          isActive: true,
          isFamilyDocument: false,
          changeRevision,
          projectHome: options.settingsFixture ? projectPointer : null,
        },
      ],
    });
  await settle(Queue.offer(sseQueue, makeDocEventFrame(1)));

  const coreLayer = desktopHostLayer(hostOwnership, {
    readRuntime,
    ports: {
      authorityDb: { path: dbPath },
      cacheDb: { path: join(stateDir, "cache.db") },
      blobs: { rootDir: join(stateDir, "blobs") },
      revitTransportLayer: makeFakeRevitTransport(options.exchange, sseQueue),
      principalVerifier: {
        port: () => port,
        resolveMcpSession,
      },
    },
  });

  const { routes, services, inProc } = makePeAppLayer(
    {
      config: hostOwnership,
      coreLayer,
      readRuntime,
      capabilities: { ...toDesktopCapabilities(hostOwnership), revit: true },
      lifecycle: { handle },
      webRoot: null,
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
  server.on("request", handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  port = addr && typeof addr !== "string" ? addr.port : 0;

  Deferred.doneUnsafe(
    handle,
    Effect.succeed({
      serviceFile: {
        pid: process.pid,
        port,
        serviceName: hostOwnership.serviceName,
        shutdownToken: "w5-service-token",
        startedAtUtc: new Date().toISOString(),
        version: "0.0.0-test",
        contractVersion: 1,
        lane: hostOwnership.lane,
        executablePath: process.execPath,
      },
      release: async () => {},
    } as unknown as ServiceHostHandle),
  );

  // Wait until FakeRevitTransport roster & document snapshot are observed by RevitFleet.
  const fleet = Context.get(serviceContext, RevitFleet);
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const roster = await settle(fleet.roster);
    if (roster.sessions.length > 0 && roster.documents.some((d) => d.act.key === DOC_KEY)) break;
    await new Promise((r) => setTimeout(r, 20));
  }

  const baseUrl = `http://127.0.0.1:${port}`;
  const serviceName = hostOwnership.serviceName;
  const journal = Context.get(serviceContext, ActionJournal);
  const history = Context.get(serviceContext, CheckpointHistory);
  const runs = Context.get(serviceContext, RunRegistry);
  const revitRead = Context.get(serviceContext, RevitRead);

  const emitDocumentChanged = async (nextRevision: number) => {
    sseSeq += 1;
    await settle(Queue.offer(sseQueue, makeDocEventFrame(nextRevision, "DocumentChanged")));
    const waitUntil = Date.now() + 5_000;
    while (Date.now() < waitUntil) {
      const roster = await settle(fleet.roster);
      if (
        roster.documents.some((d) => d.act.key === DOC_KEY && d.changeRevision === nextRevision)
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
  };

  return {
    port,
    baseUrl,
    serviceName,
    dbPath,
    projectHome,
    userHome,
    homeRead: Context.get(serviceContext, HomeRead),
    homesService: Context.get(serviceContext, HomesService),
    readRuntime,
    inProc,
    fleet,
    journal,
    history,
    runs,
    revitRead,
    emitDocumentChanged,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await settle(Scope.close(scope, { _tag: "Success", value: undefined } as never));
      if (prevProductHome === undefined) delete process.env.PE_TOOLS_PRODUCT_HOME;
      else process.env.PE_TOOLS_PRODUCT_HOME = prevProductHome;
      if (prevSharedRoot === undefined) delete process.env.PE_TOOLS_SHARED_ROOT;
      else process.env.PE_TOOLS_SHARED_ROOT = prevSharedRoot;
      closeSharedPeDb(dbPath);
      // makeIsolatedTempDir owns directory removal after the file releases its shared handles.
    },
  };
}

/**
 * What a real `ducts.snapshot.roster` answers for a walk-shaped snapshot (`DuctSnapshots` roster branch): units and
 * terminals, no segments, and evidence that measured no element (its opening only).
 */
const rosterOf = <T extends typeof ductSliceSnapshot>(walk: T) => ({
  ...walk,
  nodes: walk.nodes.filter((node) => node.kind === "equipment" || node.kind === "terminal"),
  segments: [],
  evidence: walk.evidence && { ...walk.evidence, facts: [] },
});

describe("Wave 5 Live-Integrity Witnesses (D-005..D-013, zero mocks)", () => {
  test("D-005: Pea MCP pe_do routes capabilityAct purely in-process with zero loopback HTTP, records Pea receipt in pe.db, and refuses read-only client turns", async () => {
    const dispatchedOps: Array<{ key: string; requestId: string; body: unknown }> = [];
    const mcpSessions = new Map<string, T3McpSession>([
      [
        "pea-owner-bearer",
        {
          thread: "thr-d005",
          turn: "turn-d005-1",
          stopRequested: false,
          ancestors: [],
          initiatingRole: "owner",
        },
      ],
      [
        "pea-client-bearer",
        {
          thread: "thr-d005-client",
          turn: "turn-d005-client-1",
          stopRequested: false,
          ancestors: [],
          initiatingRole: "client",
        },
      ],
    ]);

    const host = await bootLiveHost({
      mcpSessions,
      exchange: (_sessionId, request) => {
        const body = request.body ? JSON.parse(request.body) : {};
        const opKey = body.key ?? body.operationKey;
        const requestId = String(body.requestId ?? randomUUID());
        if (opKey === "host.ops.catalog") {
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: {
              hostContractVersion: HOST_CONTRACT_VERSION,
              keys: ["host.ops.catalog", "scripting.execute", "revit.apply.command.execute"],
            },
          });
        }
        if (opKey === "scripting.execute") {
          dispatchedOps.push({ key: opKey, requestId, body: body.body ?? body.request });
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            touched: {
              kind: "wrote",
              created: [],
              modified: [101],
              deleted: [],
            },
            result: {
              status: "Succeeded",
              output: "pea-wrote-42",
              diagnostics: [],
              revitVersion: "2026",
              targetFramework: "net8.0-windows",
              executionId: requestId,
            },
          });
        }
        return jsonReply({ requestId, key: opKey, verdict: "ok", result: {} });
      },
    });

    const loopbackFetches: string[] = [];
    const requests = channel("undici:request:create");
    const observe = (message: unknown) => {
      const { request } = message as { request: { origin: string; path: string } };
      const url = new URL(request.path, request.origin);
      if (["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
        loopbackFetches.push(url.origin + url.pathname);
    };
    requests.subscribe(observe);
    const context = mintContext({ kind: "human", via: "cli" });
    try {
      const recent = {
        title: "Hospital",
        path: join(host.projectHome, "Hospital.rvt"),
        year: 2026,
        isCloud: false,
        projectGuid: null,
        modelGuid: null,
        region: null,
        savedYear: 2026,
        rank: 1,
      };
      mkdirSync(join(host.userHome, "Revit"), { recursive: true });
      writeFileSync(join(host.userHome, "Revit", "recents.json"), JSON.stringify([recent]));
      // PUR-035: the graph was built at port zero. Both scoped readings must use its services.
      const response = await rawHttp(
        `${host.baseUrl}/pe/capabilities?${new URLSearchParams({ session: SESSION_ID, target: DOC_KEY })}`,
        {
          headers: { [HOST_CONTEXT_HEADER]: reveal(context) },
        },
      );
      expect(response.status).toBe(200);
      const catalog = capabilityCatalogSchema.parse(JSON.parse(response.text));
      expect.soft(loopbackFetches).toEqual([]);
      expect(catalog).toMatchObject({
        bridgeSessionId: SESSION_ID,
        sources: { catalog: { state: "ready" }, recents: { state: "ready" } },
        recents: [recent],
      });

      const mcpUrl = `${host.baseUrl}${PE_MCP_PATH}`;
      const mcpCall = async (bearer: string, payload: unknown, sessionId?: string) => {
        const res = await rawHttp(mcpUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${bearer}`,
            ...(sessionId ? { "mcp-session-id": sessionId } : {}),
          },
          body: JSON.stringify(payload),
        });
        return {
          status: res.status,
          sessionId: res.headers["mcp-session-id"],
          json: JSON.parse(res.text) as Record<string, unknown>,
        };
      };

      // 1. Initialize owner Pea MCP session.
      const init = await mcpCall("pea-owner-bearer", {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "t3-pea", version: "1.0.0" },
        },
      });
      expect(init.status).toBe(200);
      expect(init.sessionId).toBeTruthy();

      // 2. Call `pe_do` for `op:scripting.execute` without `documentFence` so Host `Do` resolves the target in-process.
      const doRes = await mcpCall(
        "pea-owner-bearer",
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "pe_do",
            arguments: {
              key: "op:scripting.execute",
              documentKey: DOC_KEY,
              input: {
                scriptContent: "return 42;",
              },
            },
          },
        },
        init.sessionId,
      );
      expect(doRes.status).toBe(200);
      const toolResult = doRes.json.result as {
        isError?: boolean;
        content: Array<{ text: string }>;
      };
      expect(toolResult.isError).not.toBe(true);
      const parsedTool = JSON.parse(toolResult.content[0]!.text) as { ok: boolean; key: string };
      expect(parsedTool.ok).toBe(true);

      // Assert ZERO loopback HTTP calls occurred!
      expect(loopbackFetches).toEqual([]);
      // Assert Revit transport actually received `scripting.execute`!
      expect(dispatchedOps.length).toBe(1);
      expect(dispatchedOps[0]!.key).toBe("scripting.execute");

      // Inspect pe.db directly: must hold a succeeded receipt with caller.kind === "pea" and exact thread:turn!
      const inspect = openPeDb(host.dbPath);
      try {
        const rows = inspect.raw
          .prepare("SELECT id, key, state, run_ref, receipt_json FROM command WHERE key = ?")
          .all("scripting.execute") as Array<{
          id: string;
          key: string;
          state: string;
          run_ref: string | null;
          receipt_json: string;
        }>;
        expect(rows.length).toBe(1);
        expect(rows[0]!.state).toBe("succeeded");
        expect(rows[0]!.run_ref).toBe("thr-d005:turn-d005-1");
        const receipt = actionReceiptSchema.parse(JSON.parse(rows[0]!.receipt_json));
        expect(receipt.caller.kind).toBe("pea");
        if (receipt.caller.kind === "pea") {
          expect(receipt.caller.thread).toBe("thr-d005");
          expect(receipt.caller.run?.thread).toBe("thr-d005");
          expect(receipt.caller.run?.turn).toBe("turn-d005-1");
        }
      } finally {
        inspect.close();
      }

      // 3. Read-only `client`-initiated Pea turn MUST still be refused!
      const clientInit = await mcpCall("pea-client-bearer", {
        jsonrpc: "2.0",
        id: 10,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "t3-client", version: "1.0.0" },
        },
      });
      expect(clientInit.status).toBe(200);
      const clientDo = await mcpCall(
        "pea-client-bearer",
        {
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: {
            name: "pe_do",
            arguments: {
              key: "op:scripting.execute",
              documentKey: DOC_KEY,
              input: {
                scriptContent: "return 99;",
              },
            },
          },
        },
        clientInit.sessionId,
      );
      expect(clientDo.status).toBe(200);
      const clientTool = clientDo.json.result as {
        isError?: boolean;
        content: Array<{ text: string }>;
      };
      const clientText = clientTool.content[0]!.text;
      // Either MCP marks it `isError: true` or returns `{ ok: false }` — either way, read-only refusal!
      const refusedClient =
        clientTool.isError === true ||
        (() => {
          try {
            return (JSON.parse(clientText) as { ok?: boolean }).ok === false;
          } catch {
            return /403|read-only|refused/i.test(clientText);
          }
        })();
      expect(refusedClient).toBe(true);
      // Still ONLY 1 dispatched op (the client turn never reached Revit!).
      expect(dispatchedOps.length).toBe(1);
      expect(loopbackFetches).toEqual([]);
    } finally {
      requests.unsubscribe(observe);
      retireContext(context);
      await host.close();
    }
  });

  test("D-006: Stop from live, another author in History and RunRegistry targets the dispatched request, and only successful writes create checkpoints", async () => {
    const inFlight = new Map<
      string,
      { readonly deferred: Deferred.Deferred<boolean>; readonly opKey: string }
    >();
    const cancelledRequestIds: string[] = [];
    let mutationLanded = false;
    const dispatched = await settle(Queue.unbounded<string>());

    const host = await bootLiveHost({
      exchange: (_sessionId, request) => {
        // Handle POST /op/<requestId>/cancel immediately!
        const cancelMatch = /^\/op\/([^/]+)\/cancel$/.exec(request.path);
        if (cancelMatch) {
          const id = decodeURIComponent(cancelMatch[1]!);
          cancelledRequestIds.push(id);
          const entry = inFlight.get(id);
          if (entry) {
            Deferred.doneUnsafe(entry.deferred, Exit.succeed(true));
          }
          return jsonReply({ ok: true, requestId: id });
        }

        const body = request.body ? JSON.parse(request.body) : {};
        const opKey = String(body.key ?? body.operationKey ?? "");
        const requestId = String(body.requestId ?? randomUUID());
        const scriptContent = String((body.body ?? body.request)?.scriptContent ?? "");

        if (opKey === "scripting.execute" && scriptContent.includes("STOP_SHOULD_NOT_LAND")) {
          const deferred = Deferred.makeUnsafe<boolean>();
          inFlight.set(requestId, { deferred, opKey });
          return Effect.gen(function* () {
            yield* Queue.offer(dispatched, requestId);
            const wasCancelled = yield* Deferred.await(deferred);
            inFlight.delete(requestId);
            if (wasCancelled) {
              return jsonReply({
                requestId,
                key: opKey,
                verdict: "cancelled",
                touched: { kind: "none", created: [], modified: [], deleted: [] },
              });
            }
            mutationLanded = true;
            return jsonReply({
              requestId,
              key: opKey,
              verdict: "ok",
              touched: { kind: "wrote", created: [], modified: [777], deleted: [] },
              result: {
                status: "Succeeded",
                output: "STOP_SHOULD_NOT_LAND",
                diagnostics: [],
                revitVersion: "2026",
                targetFramework: "net8.0-windows",
                executionId: requestId,
              },
            });
          });
        }

        if (opKey === "scripting.execute") {
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            touched: { kind: "wrote", created: [501], modified: [], deleted: [] },
            result: {
              status: "Succeeded",
              output: "checkpoint-write-ok",
              diagnostics: [],
              revitVersion: "2026",
              targetFramework: "net8.0-windows",
              executionId: requestId,
            },
          });
        }

        return jsonReply({ requestId, key: opKey, verdict: "ok", result: {} });
      },
    });

    const humanContext = mintContext({ kind: "human", via: "local" });
    const peaRun = { thread: "thr-stop-d006", turn: "turn-stop-1" };
    const pea = {
      kind: "pea",
      context: `t3:${peaRun.thread}:${peaRun.turn}`,
      thread: peaRun.thread,
      run: peaRun,
    } as const;
    const peaContext = mintContext(pea);
    try {
      await settle(host.runs.open(peaRun, [], false));
      const apiHeaders = {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
        [HOST_CONTEXT_HEADER]: reveal(humanContext),
      };

      const point = await settle(host.history.record(DOC_KEY, { kind: "captured" }));
      const snapshot = await settle(host.history.at(point.id));
      expect(snapshot._tag).toBe("Some");
      const held = {
        ...apiHeaders,
        [HOST_CONTEXT_HEADER]: reveal(peaContext),
        "x-pe-history-point": point.id,
      };
      const post = (path: string, body: unknown, headers: Record<string, string> = held) =>
        rawHttp(host.baseUrl + path, { method: "POST", headers, body: JSON.stringify(body) });
      const script = {
        key: "scripting.execute",
        target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
        input: { scriptContent: "// STOP_SHOULD_NOT_LAND" },
      };
      for (const blocked of [
        await post("/actions", { ...script, id: randomUUID() }),
        await post("/pe/do", { ...script, key: "op:scripting.execute" }),
      ]) {
        expect(blocked.status).toBe(409);
        expect(blocked.text).toContain("history.read-only");
      }

      for (const mode of ["live", "history", "history-do"]) {
        const id = randomUUID();
        expect((await post("/actions", { ...script, id }, apiHeaders)).status).toBe(202);
        const requestId = await settle(Queue.take(dispatched));
        const db = new DatabaseSync(host.dbPath, { readOnly: true });
        try {
          expect(db.prepare("SELECT * FROM op_attempt WHERE id = ?").get(requestId)).toMatchObject({
            command_id: id,
            kind: "native",
            op_key: script.key,
            state: "dispatched",
            dispatched_ms: expect.any(Number),
          });
        } finally {
          db.close();
        }

        const denied = await host.inProc.handle(
          new Request(`${IN_PROC_BASE_URL}/actions/cancel`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-pe-history-point": point.id },
            body: JSON.stringify({ id }),
          }),
          { requestId: randomUUID(), caller: { kind: "human", via: "local" }, readOnly: true },
        );
        expect(denied.status).toBe(403);
        expect(cancelledRequestIds).toEqual([]);

        if (mode === "history-do") {
          for (const key of ["op:action.read", "op:action.cancel"]) {
            const response = await post("/pe/do", { key, input: { id } });
            expect(response.status).toBe(200);
            expect(JSON.parse(response.text).result.receipt).toMatchObject({
              id,
              state: "running",
            });
          }
        } else {
          const headers = mode === "live" ? apiHeaders : held;
          const rows = await rawHttp(host.baseUrl + "/actions?id=" + id, { headers });
          expect(JSON.parse(rows.text)).toMatchObject([{ id, state: "running" }]);
          expect((await post("/actions/cancel", { id }, headers)).status).toBe(202);
        }
        expect(await settle(host.journal.wait(id))).toMatchObject({
          state: "cancelled",
          caller: { kind: "human", via: "local" },
          steps: [{ id: requestId, state: "cancelled" }],
        });
        expect((await post("/actions/cancel", { id })).status).toBe(200);
        expect(cancelledRequestIds.splice(0)).toEqual([requestId]);
        expect(mutationLanded).toBe(false);
      }
      expect(await settle(host.history.at(point.id))).toEqual(snapshot);
      expect(await settle(host.history.list(DOC_KEY))).toEqual([point]);

      // ── Witness 6A-2: RunRegistry.stop for a Pea turn aborts in-flight Revit mutation ──
      const peaActionId = randomUUID();
      const peaInProcRes = await host.inProc.handle(
        new Request(`${IN_PROC_BASE_URL}/actions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...script, id: peaActionId }),
        }),
        {
          requestId: randomUUID(),
          caller: pea,
          readOnly: false,
        },
      );
      expect(peaInProcRes.status).toBe(202);

      const peaRequestId = await settle(Queue.take(dispatched));
      await settle(host.runs.apply({ type: "stop-requested", ...peaRun }));

      expect(await settle(host.journal.wait(peaActionId))).toMatchObject({
        state: "cancelled",
        caller: { kind: "pea", run: peaRun },
        steps: [{ id: peaRequestId, state: "cancelled" }],
      });
      expect(cancelledRequestIds).toEqual([peaRequestId]);
      expect(mutationLanded).toBe(false);

      // ── Witness 6B: Succeeded document write triggers automatic afterWrite CheckpointHistory ──
      const beforePoints = await settle(host.history.list(DOC_KEY));
      const writeActionId = randomUUID();
      const writeRes = await rawHttp(`${host.baseUrl}/actions`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          id: writeActionId,
          key: "scripting.execute",
          target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
          input: { scriptContent: "return 'ok';" },
        }),
      });
      expect(writeRes.status).toBe(202);
      const settledWrite = await settle(host.journal.wait(writeActionId));
      expect(settledWrite.state).toBe("succeeded");
      expect(settledWrite.steps.length).toBeGreaterThanOrEqual(1);
      expect(settledWrite.steps[0]!.kind).toBe("native");
      expect(settledWrite.steps[0]!.state).toBe("succeeded");

      // Wait briefly for the forked `recordAfterWrite` fiber to seal the checkpoint in SQLite.
      let afterPoints = await settle(host.history.list(DOC_KEY));
      const historyDeadline = Date.now() + 3_000;
      while (
        !afterPoints.some((p) => p.reason.kind === "write" && p.reason.receipt === writeActionId) &&
        Date.now() < historyDeadline
      ) {
        await new Promise((r) => setTimeout(r, 25));
        afterPoints = await settle(host.history.list(DOC_KEY));
      }
      expect(afterPoints.length).toBeGreaterThan(beforePoints.length);
      expect(
        afterPoints.some((p) => p.reason.kind === "write" && p.reason.receipt === writeActionId),
      ).toBe(true);
    } finally {
      retireContext(peaContext);
      retireContext(humanContext);
      await host.close();
    }
  });

  test("D-007: fans.calc gets a real observation version (200) and sheet.plan / sheet.apply invoke wired deps.nativeRead cleanly", async () => {
    const ductsSnapshot = {
      ...structuredClone(ductSliceSnapshot),
      nodes: ductSliceSnapshot.nodes.map((node) =>
        node.kind === "equipment" ? { ...node, family: "Fan Coil Unit", type: "FC-1" } : node,
      ),
    };
    const nativeReadsSeen: string[] = [];
    let tablesFolder = "/ashrae";

    const host = await bootLiveHost({
      exchange: (_sessionId, request) => {
        const body = request.body ? JSON.parse(request.body) : {};
        const opKey = String(body.key ?? body.operationKey ?? "");
        const requestId = String(body.requestId ?? randomUUID());
        if (opKey) nativeReadsSeen.push(opKey);

        if (opKey === "ducts.snapshot.walk" || opKey === "ducts.snapshot.roster") {
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: ductsSnapshot,
          });
        }
        if (opKey === "ducts.tables") {
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: {
              folder: tablesFolder,
              tables: {},
              missing: [],
              unsupported: {},
            },
          });
        }
        if (opKey === "ducts.apply.plan") {
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: {
              previewOnly: true,
              writes: [],
              counts: { planned: 0, written: 0, refused: 0, unchanged: 0 },
              storeRevision: 1,
            },
          });
        }
        return jsonReply({ requestId, key: opKey, verdict: "ok", result: {} });
      },
    });

    const humanContext = mintContext({ kind: "human", via: "local" });
    try {
      // ── Witness 7A: RevitRead.native produces an authoritative document-freshness observation version (stable on unchanged document, changes on DocumentChanged) AND fans.calc succeeds 200 ──
      const { RequestIdentity: CoreRequestIdentity } = await import("@pe/host-core");
      const readTablesDirect = () =>
        settle(
          host.revitRead
            .native("ducts.tables", {
              via: null,
              request: { ids: [] },
              target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
            })
            .pipe(
              Effect.provide(FeedDepsNoopLayer),
              Effect.provideService(CoreRequestIdentity, {
                requestId: randomUUID(),
                caller: { kind: "human", via: "local" },
                readOnly: true,
              }),
            ),
        );
      const v1 = (await readTablesDirect()).version;
      const v2 = (await readTablesDirect()).version;
      expect(typeof v1).toBe("string");
      expect(v1!.length).toBeGreaterThan(0);
      expect(v1).toBe(v2);
      tablesFolder = "/ashrae-v2";
      // Volatile response payload changes at the same changeRevision keep the exact document version (D-010).
      expect((await readTablesDirect()).version).toBe(v1);
      tablesFolder = "/ashrae";
      // Real DocumentChanged SSE frame bumping changeRevision immediately advances the observation version.
      await host.emitDocumentChanged(2);
      const v3 = (await readTablesDirect()).version;
      expect(typeof v3).toBe("string");
      expect(v3).not.toBe(v1);

      const apiHeaders = {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
        [HOST_CONTEXT_HEADER]: reveal(humanContext),
      };
      // First fetch roster (`fan: "all"`), then open a specific fan from the roster so `price(...)`
      // (`fan-calc.ts:157-168`) invokes `ducts.snapshot.walk` + `ducts.tables` and verifies `.version`!
      const rosterRes = await rawHttp(`${host.baseUrl}/pe/reads/value`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          read: "fans.calc",
          args: { target: DOC_KEY, fan: "all" },
        }),
      });
      expect(rosterRes.status).toBe(200);
      const rosterBody = JSON.parse(rosterRes.text) as {
        value?: { rows?: Array<{ uniqueId?: string; unitId: number; portIndex?: number }> };
        error?: string;
      };
      expect(rosterBody.error).toBeUndefined();
      expect(Array.isArray(rosterBody.value?.rows)).toBe(true);
      expect(rosterBody.value!.rows!.length).toBeGreaterThan(0);

      const firstFan = rosterBody.value!.rows![0]!;
      const fanSubject = subjectCode({
        keyKind: "UniqueId",
        key: uniqueIdSchema.parse(firstFan.uniqueId),
        sub: { port: firstFan.portIndex! },
      });
      nativeReadsSeen.length = 0;
      const calcRes = await rawHttp(`${host.baseUrl}/pe/reads/value`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          read: "fans.calc",
          args: { target: DOC_KEY, fan: [fanSubject] },
        }),
      });
      expect(calcRes.status).toBe(200);
      expect(calcRes.text).not.toContain("Ducts read did not return an observation version");
      expect(nativeReadsSeen).toContain("ducts.snapshot.walk");
      expect(nativeReadsSeen).toContain("ducts.tables");

      // ── Witness 7B: sheet.plan invokes wired deps.nativeRead cleanly (never "requires the root native Read capability") ──
      nativeReadsSeen.length = 0;
      const ws = host.readRuntime.workspace!;
      const by = await localWriter(host.runs);
      const workKey = bindWork("fans", DOC_KEY);
      const started = await ws.start(workKey, {}, by, randomUUID());
      expect(started.ok).toBe(true);
      const viewed = await ws.view(workKey, "fans");
      expect(viewed).not.toBeNull();

      const planId = randomUUID();
      const planRes = await rawHttp(`${host.baseUrl}/actions`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          id: planId,
          key: "sheet.plan",
          target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
          input: {
            work: {
              key: workKey,
              revision: viewed!.revision,
            },
          },
        }),
      });
      // Must NEVER fail with "Ducts preparation requires the root native Read capability"!
      expect(planRes.text).not.toContain(
        "Ducts preparation requires the root native Read capability",
      );
      let planReceipt: ActionReceipt | undefined;
      if (planRes.status === 202 || planRes.status === 200) {
        const receipt = actionReceiptSchema.parse(JSON.parse(planRes.text));
        planReceipt =
          receipt.state === "running" ? await settle(host.journal.wait(planId)) : receipt;
        expect(JSON.stringify(planReceipt)).not.toContain(
          "Ducts preparation requires the root native Read capability",
        );
      }
      // Prove `deps.nativeRead.read` actually reached FakeRevitTransport during preparation!
      expect(
        nativeReadsSeen.includes("ducts.snapshot.roster") ||
          nativeReadsSeen.includes("ducts.snapshot.walk"),
      ).toBe(true);

      // Also exercise `sheet.apply` prepare path if `sheet.plan` succeeded!
      if (planReceipt?.state === "succeeded") {
        nativeReadsSeen.length = 0;
        const applyId = randomUUID();
        const applyRes = await rawHttp(`${host.baseUrl}/actions`, {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({
            id: applyId,
            key: "sheet.apply",
            target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
            input: {
              work: { key: workKey, revision: viewed!.revision },
              plan: planId,
            },
          }),
        });
        expect(applyRes.text).not.toContain(
          "Ducts preparation requires the root native Read capability",
        );
      }
      const staged = await ws.write(workKey, "fans", by, {
        kind: "apply",
        expectedRevision: viewed!.revision,
        press: randomUUID(),
        label: "Stage a fan port for an incomplete claim",
        patches: [
          {
            path: ["writeIntent", "edit"],
            value: { value: { walk: { unitId: firstFan.unitId, portIndex: firstFan.portIndex } } },
          },
        ],
      });
      expect(staged.ok).toBe(true);
      const invalid = await rawHttp(`${host.baseUrl}/actions`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          id: randomUUID(),
          key: "sheet.plan",
          target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
          input: { work: { key: workKey, revision: (await ws.view(workKey, "fans"))!.revision } },
        }),
      });
      expect(invalid.status, invalid.text).toBe(409);
      expect(JSON.parse(invalid.text)).toMatchObject({ error: { code: "ducts.claim-incomplete" } });
    } finally {
      retireContext(humanContext);
      await host.close();
    }
  });

  test("D-008: host.resource { kind: 'inventory' } decodes through bridgeSessionsListSchema with connected session and exact openDocuments", async () => {
    const host = await bootLiveHost({
      exchange: (_sessionId, request) => {
        const body = request.body ? JSON.parse(request.body) : {};
        return jsonReply({
          requestId: String(body.requestId ?? randomUUID()),
          key: body.key,
          verdict: "ok",
          result: {},
        });
      },
    });

    try {
      const res = await rawHttp(`${host.baseUrl}/pe/reads/value`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
        },
        body: JSON.stringify({
          read: "host.resource",
          args: { kind: "inventory" },
        }),
      });
      expect(res.status).toBe(200);
      const envelope = JSON.parse(res.text) as { value: unknown };

      // Decode directly through the EXACT schema `web/src/host/environment-state.ts:42` uses!
      const decoded = Schema.decodeUnknownSync(bridgeSessionsListSchema)(envelope.value);
      expect(decoded.sessions.length).toBe(1);
      expect(decoded.sessions[0]!.connected).toBe(true);
      expect(decoded.sessions[0]!.sessionId).toBe(SESSION_ID);
      expect(decoded.sessions[0]!.openDocumentCount).toBe(1);
      expect(decoded.sessions[0]!.openDocuments).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            key: DOC_KEY,
            title: "Hospital.rvt",
            fence: DOC_FENCE,
          }),
        ]),
      );
    } finally {
      await host.close();
    }
  });

  test("D-009: browser EventSource GET /feed?peRuntimeService=<service> returns 200 text/event-stream, while missing or wrong peRuntimeService refuses 403", async () => {
    const host = await bootLiveHost({
      exchange: (_sessionId, request) => {
        const body = request.body ? JSON.parse(request.body) : {};
        return jsonReply({
          requestId: String(body.requestId ?? randomUUID()),
          key: body.key,
          verdict: "ok",
          result: {},
        });
      },
    });

    try {
      const browserHeaders = {
        origin: host.baseUrl,
        "sec-fetch-site": "same-origin",
        accept: "text/event-stream",
      };

      // 1. Valid browser EventSource request with `?peRuntimeService=<serviceName>` and NO header -> 200 SSE!
      const okSse = await probeSse(
        `${host.baseUrl}/feed?${HOST_RUNTIME_SERVICE_QUERY}=${encodeURIComponent(host.serviceName)}`,
        browserHeaders,
      );
      expect(okSse.status).toBe(200);
      expect(okSse.contentType).toContain("text/event-stream");
      expect(okSse.firstChunk.length).toBeGreaterThan(0);

      // 2. Missing `?peRuntimeService=` and no header with browser Origin -> 403 runtime.owner-missing!
      const missingRes = await rawHttp(`${host.baseUrl}/feed`, {
        method: "GET",
        headers: browserHeaders,
      });
      expect(missingRes.status).toBe(403);
      expect((JSON.parse(missingRes.text) as { refusal?: { code?: string } }).refusal?.code).toBe(
        "runtime.owner-missing",
      );

      // 3. Wrong `?peRuntimeService=wrong` with browser Origin -> 403 runtime.owner-mismatch!
      const wrongRes = await rawHttp(
        `${host.baseUrl}/feed?${HOST_RUNTIME_SERVICE_QUERY}=wrong-service`,
        {
          method: "GET",
          headers: browserHeaders,
        },
      );
      expect(wrongRes.status).toBe(403);
      expect((JSON.parse(wrongRes.text) as { refusal?: { code?: string } }).refusal?.code).toBe(
        "runtime.owner-mismatch",
      );
    } finally {
      await host.close();
    }
  });

  test("D-010: RevitRead.native version stays stable across volatile walk timing/order changes (single-fan fans.calc returns 200 with zero stale-basis) and invalidates on DocumentChanged", async () => {
    const baseSnapshot = {
      ...structuredClone(ductSliceSnapshot),
      nodes: ductSliceSnapshot.nodes.map((node) =>
        node.kind === "equipment" ? { ...node, family: "Fan Coil Unit", type: "FC-1" } : node,
      ),
    };
    let walkCalls = 0;

    const host = await bootLiveHost({
      exchange: (_sessionId, request) => {
        const body = request.body ? JSON.parse(request.body) : {};
        const opKey = String(body.key ?? body.operationKey ?? "");
        const requestId = String(body.requestId ?? randomUUID());

        if (opKey === "ducts.snapshot.walk" || opKey === "ducts.snapshot.roster") {
          walkCalls += 1;
          // Mirror real Revit 2026: every live walk carries a fresh wall-clock `document.readAt`,
          // varying `document.elapsedMs` / `walk.elapsedMs`, AND unstable `segments`/`nodes`/`issues` order!
          const volatileSnapshot = structuredClone(baseSnapshot);
          volatileSnapshot.document.readAt = new Date(
            1_765_500_000_000 + walkCalls * 1_337,
          ).toISOString();
          volatileSnapshot.document.elapsedMs = 40 + walkCalls * 19;
          if (volatileSnapshot.walk) {
            volatileSnapshot.walk.elapsedMs = 12 + walkCalls * 7;
          }
          if (walkCalls % 2 === 0) {
            volatileSnapshot.segments.reverse();
            volatileSnapshot.nodes.reverse();
            volatileSnapshot.issues.reverse();
          }
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: volatileSnapshot,
          });
        }
        if (opKey === "ducts.tables") {
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: { folder: "/ashrae", tables: {}, missing: [], unsupported: {} },
          });
        }
        return jsonReply({ requestId, key: opKey, verdict: "ok", result: {} });
      },
    });

    const humanContext = mintContext({ kind: "human", via: "local" });
    try {
      const { RequestIdentity: CoreRequestIdentity } = await import("@pe/host-core");
      const readWalkDirect = () =>
        settle(
          host.revitRead
            .native("ducts.snapshot.walk", {
              via: null,
              request: { selector: { kind: "roster" } } as never,
              target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
            })
            .pipe(
              Effect.provide(FeedDepsNoopLayer),
              Effect.provideService(CoreRequestIdentity, {
                requestId: randomUUID(),
                caller: { kind: "human", via: "local" },
                readOnly: true,
              }),
            ),
        );

      // ── Witness 10A: Volatile-field stability (kills naive body-hashing) ──
      const w1 = await readWalkDirect();
      const w2 = await readWalkDirect();
      expect(w1.body.document.readAt).not.toBe(w2.body.document.readAt);
      expect(w1.body.document.elapsedMs).not.toBe(w2.body.document.elapsedMs);
      expect(w1.version).toBe(
        `doc:${DOC_FENCE.incarnationId}:${DOC_FENCE.openId}:${DOC_FENCE.keyEpoch}:1`,
      );
      expect(w2.version).toBe(w1.version);

      const apiHeaders = {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
        [HOST_CONTEXT_HEADER]: reveal(humanContext),
      };

      // Fetch roster to pick a real fan subject.
      const rosterRes = await rawHttp(`${host.baseUrl}/pe/reads/value`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({ read: "fans.calc", args: { target: DOC_KEY, fan: "all" } }),
      });
      expect(rosterRes.status).toBe(200);
      const rosterJson = JSON.parse(rosterRes.text) as {
        value: { rows: Array<{ unitId: number; uniqueId: string; portIndex: number }> };
      };
      const fanRow = rosterJson.value.rows[0]!;
      const fanSubject = subjectCode({
        keyKind: "UniqueId",
        key: uniqueIdSchema.parse(fanRow.uniqueId),
        sub: { port: fanRow.portIndex },
      });

      // Drive real single-fan `fans.calc` (openFan -> fanOverview + fanInputs + fanElements + fanCalcBreakdown)
      // while EVERY consecutive `ducts.snapshot.walk` mutates readAt/elapsedMs/array order!
      const walksBefore = walkCalls;
      const openRes = await rawHttp(`${host.baseUrl}/pe/reads/value`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          read: "fans.calc",
          args: { target: DOC_KEY, fan: [fanSubject] },
        }),
      });
      expect(openRes.status).toBe(200);
      expect(openRes.text).not.toContain("Stale sheet basis");
      // Prove multiple volatile `ducts.snapshot.walk` calls actually ran inside openFan!
      expect(walkCalls - walksBefore).toBeGreaterThanOrEqual(4);

      const openJson = JSON.parse(openRes.text) as {
        value: {
          open: {
            overview: { basis: string };
            inputs: { basis: string };
            elements: { basis: string };
            calcBreakdown: { basis: string };
          } | null;
        };
      };
      expect(openJson.value.open).not.toBeNull();
      const overviewBasis = openJson.value.open!.overview.basis;
      expect(overviewBasis.length).toBeGreaterThan(0);
      expect(openJson.value.open!.inputs.basis).toBe(overviewBasis);
      expect(openJson.value.open!.elements.basis).toBe(overviewBasis);
      expect(openJson.value.open!.calcBreakdown.basis).toBe(overviewBasis);

      // A separate detail read carrying `overviewBasis` on the SAME unchanged document (despite new readAt/order) succeeds 200!
      const sameRevDetailRes = await rawHttp(`${host.baseUrl}/pe/reads/value`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          read: "fans.calc-detail",
          args: {
            target: DOC_KEY,
            mode: "fan",
            unitId: fanRow.unitId,
            portIndex: fanRow.portIndex,
            basis: overviewBasis,
            detail: { kind: "inputs" },
          },
        }),
      });
      expect(sameRevDetailRes.status).toBe(200);

      // ── Witness 10B: Document-change invalidation (kills constant/static version) ──
      await host.emitDocumentChanged(2);
      const w3 = await readWalkDirect();
      expect(w3.version).toBe(
        `doc:${DOC_FENCE.incarnationId}:${DOC_FENCE.openId}:${DOC_FENCE.keyEpoch}:2`,
      );
      expect(w3.version).not.toBe(w1.version);

      // A detail read carrying the pre-change `overviewBasis` MUST now honestly fail "Stale sheet basis"!
      const staleDetailRes = await rawHttp(`${host.baseUrl}/pe/reads/value`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          read: "fans.calc-detail",
          args: {
            target: DOC_KEY,
            mode: "fan",
            unitId: fanRow.unitId,
            portIndex: fanRow.portIndex,
            basis: overviewBasis,
            detail: { kind: "inputs" },
          },
        }),
      });
      expect(staleDetailRes.status).toBe(500);
      expect(staleDetailRes.text).toContain("Stale sheet basis");
    } finally {
      retireContext(humanContext);
      await host.close();
    }
  });

  test("D-011: POST /actions sheet.plan sends the reviewed opening and revision to Read-effect ducts.apply.plan and succeeds", async () => {
    const ductsSnapshot = {
      ...structuredClone(ductSliceSnapshot),
      nodes: ductSliceSnapshot.nodes.map((node) =>
        node.kind === "equipment" ? { ...node, family: "Fan Coil Unit", type: "FC-1" } : node,
      ),
    };
    const planDispatches: Array<{
      readonly key: string;
      readonly target: {
        key?: string;
        changeRevision?: number;
        fence?: { incarnationId?: string; openId?: string; keyEpoch?: number };
      } | null;
    }> = [];
    const planExpects: unknown[] = [];

    const host = await bootLiveHost({
      exchange: (_sessionId, request) => {
        const body = request.body ? JSON.parse(request.body) : {};
        const opKey = String(body.key ?? body.operationKey ?? "");
        const requestId = String(body.requestId ?? randomUUID());

        if (opKey === "ducts.snapshot.walk" || opKey === "ducts.snapshot.roster") {
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: opKey === "ducts.snapshot.roster" ? rosterOf(ductsSnapshot) : ductsSnapshot,
          });
        }
        if (opKey === "ducts.tables") {
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: { folder: "/ashrae", tables: {}, missing: [], unsupported: {} },
          });
        }
        if (opKey === "ducts.apply.plan") {
          planDispatches.push({ key: opKey, target: body.target ?? null });
          planExpects.push((body.body ?? body.request)?.expect);
          // Strict guard mirroring real Revit 2026: refuse ducts.apply.plan if fence.openId is missing!
          if (!body.target?.fence?.openId) {
            return jsonReply(
              {
                requestId,
                key: opKey,
                verdict: "refused",
                code: "document-required",
                detail: "This operation requires a document target: pass --doc <openId>.",
              },
              409,
            );
          }
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            ranOn: body.target,
            result: {
              previewOnly: true,
              writes: [
                {
                  kind: "store",
                  id: 0,
                  outcome: "planned",
                },
              ],
              counts: { planned: 1, written: 0, refused: 0, unchanged: 0 },
              storeRevision: 1,
            },
          });
        }
        return jsonReply({ requestId, key: opKey, verdict: "ok", result: {} });
      },
    });

    const humanContext = mintContext({ kind: "human", via: "local" });
    try {
      const apiHeaders = {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
        [HOST_CONTEXT_HEADER]: reveal(humanContext),
      };

      // Seed both sibling Work docs and stage one rule table edit on `duct-systems` so `sheet.plan`
      // has real work to plan (`nothingToWrite: false`) and MUST dispatch `ducts.apply.plan`!
      const ws = host.readRuntime.workspace!;
      const by = await localWriter(host.runs);
      const fansWorkKey = bindWork("fans", DOC_KEY);
      const ductsWorkKey = bindWork("duct-systems", DOC_KEY);
      expect((await ws.start(fansWorkKey, {}, by, randomUUID())).ok).toBe(true);
      expect((await ws.start(ductsWorkKey, {}, by, randomUUID())).ok).toBe(true);
      const ductsInitial = await ws.view(ductsWorkKey, "duct-systems");
      expect(ductsInitial).not.toBeNull();
      const stagedRule = await ws.write(ductsWorkKey, "duct-systems", by, {
        kind: "apply",
        expectedRevision: ductsInitial!.revision,
        press: "press-d011-plan",
        label: "Stage round elbow rule table for D-011 witness",
        patches: [
          {
            path: ["rules", "elbow-round-smooth", "edit"],
            value: { value: { table: "CD3-21" } },
          },
        ],
      });
      expect(stagedRule.ok).toBe(true);
      const ductsViewed = await ws.view(ductsWorkKey, "duct-systems");
      expect(ductsViewed).not.toBeNull();

      const planId = randomUUID();
      const planRes = await rawHttp(`${host.baseUrl}/actions`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          id: planId,
          key: "sheet.plan",
          target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
          input: {
            work: {
              key: ductsWorkKey,
              revision: ductsViewed!.revision,
            },
          },
        }),
      });
      expect(planRes.status).toBe(202);
      const settled = await settle(host.journal.wait(planId));
      expect(settled.state).toBe("succeeded");
      expect(settled.steps.length).toBeGreaterThanOrEqual(1);
      expect(settled.steps[0]!.key).toBe("ducts.apply.plan");

      // This read seals the plan, so it must target the basis (revision and source) used for review.
      expect(planDispatches).toEqual([
        {
          key: "ducts.apply.plan",
          target: { key: DOC_KEY, fence: DOC_FENCE, changeRevision: 1, source: DOC_KEY },
        },
      ]);
      // The write carries the native evidence of every read its proposal decided from, verbatim. This store-only
      // ruling decides from the slot roster and the roster snapshot, so the one roster answer is sent for each read.
      // Native code, not the host, judges it; this witnesses forwarding only.
      const roster = rosterOf(ductsSnapshot).evidence;
      expect(planExpects).toEqual([{ reads: [roster, roster] }]);
    } finally {
      retireContext(humanContext);
      await host.close();
    }
  });

  test("D-012: POST /actions sheet.apply forwards via='sheet.apply' on /op/run through OpCallGate, while direct POST /call cannot forge via", async () => {
    const ductsSnapshot = {
      ...structuredClone(ductSliceSnapshot),
      nodes: ductSliceSnapshot.nodes.map((node) =>
        node.kind === "equipment" ? { ...node, family: "Fan Coil Unit", type: "FC-1" } : node,
      ),
    };
    const internalDispatches: Array<{
      readonly key: string;
      readonly hasViaKey: boolean;
      readonly via: unknown;
    }> = [];

    const host = await bootLiveHost({
      exchange: (_sessionId, request) => {
        const body = request.body ? (JSON.parse(request.body) as Record<string, unknown>) : {};
        const opKey = String(body.key ?? body.operationKey ?? "");
        const requestId = String(body.requestId ?? randomUUID());
        const hasViaKey = Object.hasOwn(body, "via");
        const via = body.via;

        // Mirror Revit's `OpCallGate.Require(op.Definition, via, body)` for Internal == true ops!
        if (opKey === "ducts.apply" || opKey === "revit.detail.parameter-values") {
          internalDispatches.push({ key: opKey, hasViaKey, via });
          if (typeof via !== "string" || via.trim().length === 0) {
            return jsonReply(
              {
                requestId,
                key: opKey,
                verdict: "failed",
                code: "BadRequest",
                detail: `'${opKey}' is internal; invoke its derived command.`,
              },
              400,
            );
          }
        }

        if (opKey === "ducts.snapshot.walk" || opKey === "ducts.snapshot.roster") {
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: ductsSnapshot,
          });
        }
        if (opKey === "ducts.tables") {
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: { folder: "/ashrae", tables: {}, missing: [], unsupported: {} },
          });
        }
        if (opKey === "ducts.apply.plan") {
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            ranOn: body.target,
            result: {
              previewOnly: true,
              writes: [{ kind: "store", id: 0, outcome: "planned" }],
              counts: { planned: 1, written: 0, refused: 0, unchanged: 0 },
              storeRevision: 1,
            },
          });
        }
        if (opKey === "ducts.apply") {
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            ranOn: body.target,
            touched: { kind: "wrote", created: [], modified: [0], deleted: [] },
            result: {
              previewOnly: false,
              writes: [{ kind: "store", id: 0, outcome: "written" }],
              counts: { planned: 0, written: 1, refused: 0, unchanged: 0 },
              storeRevision: 2,
            },
          });
        }
        return jsonReply({ requestId, key: opKey, verdict: "ok", result: {} });
      },
    });

    const humanContext = mintContext({ kind: "human", via: "local" });
    try {
      const apiHeaders = {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
        [HOST_CONTEXT_HEADER]: reveal(humanContext),
      };

      // Stage one rule table edit on `duct-systems` so `sheet.plan` + `sheet.apply` dispatch `ducts.apply`!
      const ws = host.readRuntime.workspace!;
      const by = await localWriter(host.runs);
      const fansWorkKey = bindWork("fans", DOC_KEY);
      const ductsWorkKey = bindWork("duct-systems", DOC_KEY);
      expect((await ws.start(fansWorkKey, {}, by, randomUUID())).ok).toBe(true);
      expect((await ws.start(ductsWorkKey, {}, by, randomUUID())).ok).toBe(true);
      const ductsInitial = await ws.view(ductsWorkKey, "duct-systems");
      expect(ductsInitial).not.toBeNull();
      const stagedRule = await ws.write(ductsWorkKey, "duct-systems", by, {
        kind: "apply",
        expectedRevision: ductsInitial!.revision,
        press: "press-d012-apply",
        label: "Stage round elbow rule table for D-012 witness",
        patches: [
          {
            path: ["rules", "elbow-round-smooth", "edit"],
            value: { value: { table: "CD3-21" } },
          },
        ],
      });
      expect(stagedRule.ok).toBe(true);
      const ductsViewed = await ws.view(ductsWorkKey, "duct-systems");
      expect(ductsViewed).not.toBeNull();

      // 1. Run `sheet.plan`, then `sheet.apply` -> `ducts.apply` MUST carry `via: "sheet.apply"` and succeed!
      const planId = randomUUID();
      const planRes = await rawHttp(`${host.baseUrl}/actions`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          id: planId,
          key: "sheet.plan",
          target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
          input: { work: { key: ductsWorkKey, revision: ductsViewed!.revision } },
        }),
      });
      expect(planRes.status).toBe(202);
      const settledPlan = await settle(host.journal.wait(planId));
      expect(settledPlan.state).toBe("succeeded");

      const applyId = randomUUID();
      const applyRes = await rawHttp(`${host.baseUrl}/actions`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          id: applyId,
          key: "sheet.apply",
          target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
          input: {
            work: { key: ductsWorkKey, revision: ductsViewed!.revision },
          },
        }),
      });
      expect(applyRes.status, `sheet.apply response: ${applyRes.text}`).toBe(202);
      const settledApply = await settle(host.journal.wait(applyId));
      expect(settledApply.state).toBe("succeeded");
      expect(
        settledApply.steps.some((s) => s.key === "ducts.apply" && s.state === "succeeded"),
      ).toBe(true);
      expect(internalDispatches).toEqual([
        { key: "ducts.apply", hasViaKey: true, via: "sheet.apply" },
      ]);

      // 2. Direct `POST /call` for `ducts.apply` MUST be refused (raw mutation retired on `/call`, never forges `via`).
      const directApplyCall = await rawHttp(`${host.baseUrl}/call`, {
        method: "POST",
        headers: {
          ...apiHeaders,
          [HOST_RPC_DOCUMENT_KEY_HEADER]: DOC_KEY,
          [HOST_RPC_BRIDGE_SESSION_HEADER]: SESSION_ID,
        },
        body: JSON.stringify({ key: "ducts.apply", request: {} }),
      });
      expect(directApplyCall.status).toBe(409);
      expect(internalDispatches).toHaveLength(1);

      // 3. Direct `POST /call` for an Internal == true Read op (`revit.detail.parameter-values`) MUST
      //    omit `via` on the wire so Revit's `OpCallGate.Require` refuses it with 400!
      const directInternalRead = await rawHttp(`${host.baseUrl}/call`, {
        method: "POST",
        headers: {
          ...apiHeaders,
          [HOST_RPC_DOCUMENT_KEY_HEADER]: DOC_KEY,
          [HOST_RPC_BRIDGE_SESSION_HEADER]: SESSION_ID,
        },
        body: JSON.stringify({
          key: "revit.detail.parameter-values",
          request: { edits: [{ elementId: 101, parameterName: "Mark", value: "M1" }] },
        }),
      });
      expect(directInternalRead.status).toBe(400);
      expect(directInternalRead.text).toContain(
        "'revit.detail.parameter-values' is internal; invoke its derived command.",
      );
      expect(internalDispatches).toEqual([
        { key: "ducts.apply", hasViaKey: true, via: "sheet.apply" },
        { key: "revit.detail.parameter-values", hasViaKey: false, via: undefined },
      ]);
    } finally {
      retireContext(humanContext);
      await host.close();
    }
  });

  async function checkStagedFans(denyUserTier: boolean) {
    const ductsSnapshot = {
      ...structuredClone(ductSliceSnapshot),
      nodes: ductSliceSnapshot.nodes.map((node) =>
        node.kind === "equipment" ? { ...node, family: "Fan Coil Unit", type: "FC-1" } : node,
      ),
    };
    const seenRosterLabelParams: Array<string | undefined> = [];

    const host = await bootLiveHost({
      settingsFixture: denyUserTier ? "denied-user" : "readable-user",
      exchange: (_sessionId, request) => {
        const body = request.body ? JSON.parse(request.body) : {};
        const opKey = String(body.key ?? body.operationKey ?? "");
        const requestId = String(body.requestId ?? randomUUID());
        if (opKey === "ducts.snapshot.roster" || opKey === "ducts.snapshot.walk") {
          if (opKey === "ducts.snapshot.roster") {
            seenRosterLabelParams.push(
              (body.body as { labelParameter?: string } | undefined)?.labelParameter,
            );
          }
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: ductsSnapshot,
          });
        }
        if (opKey === "ducts.tables") {
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: { folder: "/ashrae", tables: {}, missing: [], unsupported: {} },
          });
        }
        return jsonReply({ requestId, key: opKey, verdict: "ok", result: {} });
      },
    });

    const humanContext = mintContext({ kind: "human", via: "local" });
    const userSettings = join(host.userHome, "Settings", "ducts.json");
    try {
      const apiHeaders = {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
        [HOST_CONTEXT_HEADER]: reveal(humanContext),
      };

      const readTiers = () =>
        settle(host.homeRead.tiers("ducts", DOC_KEY).pipe(Effect.provide(FeedDepsNoopLayer)));
      const writeFirmSetting = async (designFriction: number) => {
        const tier = (await readTiers()).find(({ home }) => home.tier === "firm");
        if (!tier?.sha256) throw new Error("Expected existing firm ducts settings");
        const by = await localWriter(host.runs);
        const receipt = await settle(
          host.homesService.apply(
            [
              {
                at: tier.at,
                bytes: encoder.encode(JSON.stringify({ designFriction })),
                expect: { priorSha256: tier.sha256 },
              },
            ],
            by,
          ),
        );
        expect(receipt).toMatchObject([{ priorSha256: tier.sha256 }]);
      };

      // 1. Read initial revisions for `duct-systems` and `fans` Work via HTTP.
      const getDucts0 = await rawHttp(
        `${host.baseUrl}/pe/route-state/duct-systems?target=${encodeURIComponent(DOC_KEY)}`,
        { method: "GET", headers: apiHeaders },
      );
      expect(getDucts0.status).toBe(200);
      const initialDucts = JSON.parse(getDucts0.text) as { revision: number };

      const getFans0 = await rawHttp(
        `${host.baseUrl}/pe/route-state/fans?target=${encodeURIComponent(DOC_KEY)}`,
        { method: "GET", headers: apiHeaders },
      );
      expect(getFans0.status).toBe(200);
      const initialFans = JSON.parse(getFans0.text) as { revision: number };

      // 2. Stage real Work via `POST /pe/route-state/duct-systems/apply?target=<DOC_KEY>` and
      //    `POST /pe/route-state/fans/apply?target=<DOC_KEY>` (writes the bare docs into pe.db).
      const applyDuctsRes = await rawHttp(
        `${host.baseUrl}/pe/route-state/duct-systems/apply?target=${encodeURIComponent(DOC_KEY)}`,
        {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({
            expectedRevision: initialDucts.revision,
            press: "press-d013-stage-ducts",
            label: "Stage rule table and labelParameter for D-013 witness",
            patches: [
              {
                path: ["rules", "elbow-round-smooth", "edit"],
                value: { value: { table: "CD3-21" } },
              },
              {
                path: ["labelParameter", "edit"],
                value: { value: "PE_Equipment_Mark" },
              },
            ],
          }),
        },
      );
      expect(applyDuctsRes.status).toBe(200);
      const stagedDucts = JSON.parse(applyDuctsRes.text) as { ok?: boolean; revision: number };
      expect(stagedDucts.ok).toBe(true);
      expect(stagedDucts.revision).toBe(initialDucts.revision + 1);

      const fanSubjectCode = subjectCode({
        keyKind: "UniqueId",
        key: uniqueIdSchema.parse("fixture:100"),
      });
      const applyFansRes = await rawHttp(
        `${host.baseUrl}/pe/route-state/fans/apply?target=${encodeURIComponent(DOC_KEY)}`,
        {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({
            expectedRevision: initialFans.revision,
            press: "press-d013-stage-fans",
            label: "Stage ratedEsp for D-013 witness",
            patches: [
              {
                path: ["ratedEsp", fanSubjectCode, "edit"],
                value: { value: { inWg: 1.75 } },
              },
            ],
          }),
        },
      );
      expect(applyFansRes.status).toBe(200);
      const stagedFans = JSON.parse(applyFansRes.text) as { ok?: boolean; revision: number };
      expect(stagedFans.ok).toBe(true);
      expect(stagedFans.revision).toBe(initialFans.revision + 1);

      // Prove pe.db stores the bare route doc, with the route's schema stamp in its own column.
      const inspectDb = new DatabaseSync(host.dbPath, { readOnly: true });
      try {
        for (const [kind, expectedRev] of [
          ["duct-systems", stagedDucts.revision],
          ["fans", stagedFans.revision],
        ] as const) {
          const row = inspectDb
            .prepare("SELECT revision, schema_version, doc_json FROM subject WHERE kind = ?")
            .get(kind) as
            | { revision: number; schema_version: number; doc_json: string }
            | undefined;
          expect(row).toBeDefined();
          expect(row!.revision).toBe(expectedRev);
          expect(row!.schema_version).toBeGreaterThanOrEqual(1);
          const stored = JSON.parse(row!.doc_json) as Record<string, unknown>;
          for (const envelopeKey of ["version", "schemaVersion", "revision", "doc"])
            expect(stored).not.toHaveProperty(envelopeKey);
        }
      } finally {
        inspectDb.close();
      }

      seenRosterLabelParams.length = 0;
      const pressures = await rawHttp(`${host.baseUrl}/pe/reads/value`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({ read: "fans.pressures", args: { target: DOC_KEY } }),
      });
      expect(pressures.status, pressures.text).toBe(200);
      expect(
        JSON.parse(pressures.text).value.rows.find((row: { unitId: number }) => row.unitId === 100)
          ?.ratedEspInWg,
      ).toBe(1.75);
      expect(seenRosterLabelParams.length).toBeGreaterThan(0);
      expect(new Set(seenRosterLabelParams)).toEqual(new Set(["PE_Equipment_Mark"]));
      const held = JSON.parse(pressures.text) as { seq: number; deps: string[] };
      const expectStaleAfterSettingChange = async (
        answer: typeof held,
        tier: "firm" | "project" | "user",
      ) => {
        const dep = feedDep.settings(tier, "ducts");
        const fact = await readFeedUntil(
          `${host.baseUrl}/feed?after=${answer.seq}`,
          apiHeaders,
          (raw) => feedFactSchema.safeParse(raw).data?.event.dep === dep,
        );
        expect(staleUnder(answer, feedFactSchema.parse(fact))).toBe(true);
      };
      expect(held.deps).toEqual(
        expect.arrayContaining([
          feedDep.settings("firm", "ducts"),
          feedDep.settings("user", "ducts"),
          feedDep.settings("project", "ducts"),
        ]),
      );
      await writeFirmSetting(0.11);
      await expectStaleAfterSettingChange(held, "firm");

      // Edit existing files on disk to exercise the project and user directory watchers.
      writeFileSync(
        join(host.projectHome, "Settings", "ducts.json"),
        JSON.stringify({ designFriction: 0.21 }),
      );
      await expectStaleAfterSettingChange(held, "project");
      if (!denyUserTier) {
        writeFileSync(userSettings, JSON.stringify({ designFriction: 0.24 }));
        await expectStaleAfterSettingChange(held, "user");
      }

      if (denyUserTier) {
        const tiers = await readTiers();
        const user = tiers.find((tier) => tier.home.tier === "user")!;
        expect(user).toMatchObject({
          value: null,
          sha256: null,
          problem: expect.stringContaining("refused access"),
        });
        expect(tiers.find((tier) => tier.home.tier === "firm")).toMatchObject({
          value: { designFriction: 0.11 },
          problem: null,
        });
        const direct = await settle(
          host.homeRead.file(user.at).pipe(Effect.result, Effect.provide(FeedDepsNoopLayer)),
        );
        expect(direct).toMatchObject({
          _tag: "Failure",
          failure: { problem: "home.denied", status: 403 },
        });

        // The Settings screen needs the first Machine census frame from this host.
        await expect
          .poll(
            async () =>
              (
                await rawHttp(`${host.baseUrl}/pe/reads/value`, {
                  method: "POST",
                  headers: apiHeaders,
                  body: JSON.stringify({ read: "host.resource", args: { kind: "machine" } }),
                })
              ).status,
          )
          .toBe(200);
        const settings = await rawHttp(`${host.baseUrl}/pe/reads/value`, {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({ read: "settings.machine", args: {} }),
        });
        expect(settings.status, settings.text).toBe(200);
        const screen = JSON.parse(settings.text);
        expect(screen.value.settings.ducts).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ tier: "user", sha256: null, error: expect.any(String) }),
            expect.objectContaining({ tier: "firm", json: { designFriction: 0.11 } }),
          ]),
        );
        await writeFirmSetting(0.12);
        await expectStaleAfterSettingChange(screen, "firm");
      }
      seenRosterLabelParams.length = 0;
      // 3. Call real `POST /pe/reads/value` `fans.roster` (invokes `ductsCoreReads.designLayers` -> `WorkRead` -> `ductsDocumentSchema.parse`).
      //    MUST return HTTP 200 (zero 500 `Unrecognized keys: "version", "schemaVersion", "revision", "doc"`)
      //    AND reflect the staged `ratedEsp` (1.75 in-wg) in the returned roster!
      const rosterRes = await rawHttp(`${host.baseUrl}/pe/reads/value`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          read: "fans.roster",
          args: { target: DOC_KEY },
        }),
      });
      expect(rosterRes.status).toBe(200);
      expect(rosterRes.text).not.toContain("Unrecognized keys");
      const rosterJson = JSON.parse(rosterRes.text) as {
        value: {
          rows: Array<{ unitId: number; ratedEspInWg: number | null }>;
        };
      };
      const fanRow = rosterJson.value.rows.find((r) => r.unitId === 100);
      expect(fanRow).toBeDefined();
      expect(fanRow!.ratedEspInWg).toBe(1.75);

      expect(seenRosterLabelParams).toEqual(["PE_Equipment_Mark"]);
      // 4. Also call `ducts.overview` to verify `ductsCoreReads.designLayers` feeds staged `labelParameter`!
      seenRosterLabelParams.length = 0;
      const overviewRes = await rawHttp(`${host.baseUrl}/pe/reads/value`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          read: "ducts.overview",
          args: { target: DOC_KEY },
        }),
      });
      expect(overviewRes.status).toBe(200);
      expect(seenRosterLabelParams).toContain("PE_Equipment_Mark");
    } finally {
      if (denyUserTier && existsSync(userSettings)) chmodSync(userSettings, 0o600);
      retireContext(humanContext);
      await host.close();
    }
  }
  test("D-013: Staging Work via POST /pe/route-state/duct-systems/apply keeps POST /pe/reads/value fans.roster 200 and reflects staged Work", () =>
    checkStagedFans(false));
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "PUR-017: fans.pressures uses permitted settings tiers when the user file denies access",
    () => checkStagedFans(true),
  );
  test("D-015: the capability catalogue reads Revit's internal command list with via='route:capabilities.find' through OpCallGate, while direct POST /call cannot", async () => {
    const commandListDispatches: Array<{ readonly hasViaKey: boolean; readonly via: unknown }> = [];
    const host = await bootLiveHost({
      exchange: (_sessionId, request) => {
        const body = request.body ? (JSON.parse(request.body) as Record<string, unknown>) : {};
        const opKey = String(body.key ?? body.operationKey ?? "");
        const requestId = String(body.requestId ?? randomUUID());
        if (opKey === "revit.read.commands.list") {
          commandListDispatches.push({ hasViaKey: Object.hasOwn(body, "via"), via: body.via });
          // Mirror Revit's `OpCallGate.Require`: `Internal = true` (RevitDataRequestService.cs).
          if (typeof body.via !== "string" || body.via.trim().length === 0)
            return jsonReply(
              {
                requestId,
                key: opKey,
                verdict: "failed",
                code: "BadRequest",
                detail: `'${opKey}' is internal; invoke its derived command.`,
              },
              400,
            );
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: {
              rows: [
                {
                  id: "ID_OBJECTS_WALL",
                  title: "Wall",
                  path: "Architecture > Build > Wall",
                  shortcut: "WA",
                  canPost: true,
                  iconPngBase64: null,
                },
                { id: "ID_FILE_SAVE", title: "Save", path: null, shortcut: null, canPost: false },
              ],
              page: { totalCount: 2, returnedCount: 2, isTruncated: false },
            },
          });
        }
        return jsonReply({ requestId, key: opKey, verdict: "ok", result: {} });
      },
    });
    const humanContext = mintContext({ kind: "human", via: "local" });
    try {
      const apiHeaders = {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
        [HOST_CONTEXT_HEADER]: reveal(humanContext),
      };

      // (a) Direct `POST /call` names no derived command: `via` never crosses the wire, so the gate
      //     refuses it. No browser or Pea caller can reach the internal list around the catalogue.
      const direct = await rawHttp(`${host.baseUrl}/call`, {
        method: "POST",
        headers: {
          ...apiHeaders,
          [HOST_RPC_DOCUMENT_KEY_HEADER]: DOC_KEY,
          [HOST_RPC_BRIDGE_SESSION_HEADER]: SESSION_ID,
        },
        body: JSON.stringify({ key: "revit.read.commands.list", request: {} }),
      });
      expect(direct.status).toBe(400);
      expect(direct.text).toContain(
        "'revit.read.commands.list' is internal; invoke its derived command.",
      );
      expect(commandListDispatches).toEqual([{ hasViaKey: false, via: undefined }]);

      // (b) The catalogue door One Find and Pea's find read (`host.resource` `capabilities` for one
      //     open document) sends the route's provenance, passes the gate, and projects the rows.
      const res = await rawHttp(`${host.baseUrl}/pe/reads/value`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          read: "host.resource",
          args: { kind: "capabilities", doc: DOC_KEY, session: SESSION_ID },
        }),
      });
      expect(res.status, res.text).toBe(200);
      const catalog = capabilityCatalogSchema.parse(
        (JSON.parse(res.text) as { value: unknown }).value,
      );
      expect(catalog.sources["Revit commands"]).toEqual({ state: "ready" });
      expect(
        catalog.capabilities
          .filter((row) => row.kind === "revit")
          .map(({ key, title, description, finds, availability }) => ({
            key,
            title,
            description,
            finds,
            availability: availability?.state,
          })),
      ).toEqual([
        {
          key: "revit:ID_OBJECTS_WALL",
          title: "Wall",
          description: "Architecture > Build > Wall",
          finds: ["Architecture > Build > Wall", "WA"],
          availability: "available",
        },
        {
          key: "revit:ID_FILE_SAVE",
          title: "Save",
          description: "Post this command in Revit.",
          finds: [],
          availability: "unavailable",
        },
      ]);
      expect(commandListDispatches.slice(1)).toEqual([
        { hasViaKey: true, via: "route:capabilities.find" },
      ]);
    } finally {
      retireContext(humanContext);
      await host.close();
    }
  });

  test("W5 Work unification: sheet.apply retires consumed duct-systems cells in its settle transaction, keeps a later edit, stamps the receipt, and rolls back whole", async () => {
    const ductsSnapshot = {
      ...structuredClone(ductSliceSnapshot),
      nodes: ductSliceSnapshot.nodes.map((node) =>
        node.kind === "equipment" ? { ...node, family: "Fan Coil Unit", type: "FC-1" } : node,
      ),
    };
    // `ducts.apply` waits on this gate when one is set, so a write can land mid-run.
    let applyGate: Promise<void> | null = null;
    let applyReached = () => {};
    const host = await bootLiveHost({
      exchange: (_sessionId, request) => {
        const body = request.body ? (JSON.parse(request.body) as Record<string, unknown>) : {};
        const opKey = String(body.key ?? body.operationKey ?? "");
        const requestId = String(body.requestId ?? randomUUID());
        if (opKey === "ducts.snapshot.walk" || opKey === "ducts.snapshot.roster")
          return jsonReply({ requestId, key: opKey, verdict: "ok", result: ductsSnapshot });
        if (opKey === "ducts.tables")
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: { folder: "/ashrae", tables: {}, missing: [], unsupported: {} },
          });
        if (opKey === "ducts.apply.plan")
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            ranOn: body.target,
            result: {
              previewOnly: true,
              writes: [{ kind: "store", id: 0, outcome: "planned" }],
              counts: { planned: 1, written: 0, refused: 0, unchanged: 0 },
              storeRevision: 1,
            },
          });
        if (opKey === "ducts.apply") {
          const reply = jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            ranOn: body.target,
            touched: { kind: "wrote", created: [], modified: [0], deleted: [] },
            result: {
              previewOnly: false,
              writes: [{ kind: "store", id: 0, outcome: "written" }],
              counts: { planned: 0, written: 1, refused: 0, unchanged: 0 },
              storeRevision: 2,
            },
          });
          applyReached();
          const gate = applyGate;
          return gate ? Effect.promise(() => gate.then(() => reply)) : reply;
        }
        return jsonReply({ requestId, key: opKey, verdict: "ok", result: {} });
      },
    });

    const human = { kind: "human", via: "local" } as const;
    const peaRun = { thread: "thr-w5-unify", turn: "turn-w5-unify-1" };
    const pea = {
      kind: "pea",
      context: `t3:${peaRun.thread}:${peaRun.turn}`,
      thread: peaRun.thread,
      run: peaRun,
    } as const;
    // The host holds one live context credential at a time: each request mints its caller's own.
    const send = async (
      caller: typeof human | typeof pea,
      url: string,
      init: { method: string; body?: string },
    ) => {
      const token = mintContext(caller);
      try {
        return await rawHttp(url, {
          ...init,
          headers: {
            "content-type": "application/json",
            [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
            [HOST_CONTEXT_HEADER]: reveal(token),
          },
        });
      } finally {
        retireContext(token);
      }
    };
    const ductsKey = bindWork("duct-systems", DOC_KEY);
    const ductsUrl = `${host.baseUrl}/pe/route-state/duct-systems?target=${encodeURIComponent(DOC_KEY)}`;
    const applyUrl = `${host.baseUrl}/pe/route-state/duct-systems/apply?target=${encodeURIComponent(DOC_KEY)}`;
    const A = ["rules", "elbow-round-smooth", "edit"];
    const B = ["rules", "elbow-rect-smooth", "edit"];
    const current = async () => {
      const res = await send(human, ductsUrl, { method: "GET" });
      expect(res.status).toBe(200);
      return JSON.parse(res.text) as {
        revision: number;
        doc: { rules?: Record<string, { edit?: { value?: unknown } | null } | undefined> };
      };
    };
    const stage = async (
      caller: typeof human | typeof pea,
      press: string,
      patches: ReadonlyArray<{ path: string[]; value: unknown }>,
    ) => {
      const expectedRevision = (await current()).revision;
      const res = await send(caller, applyUrl, {
        method: "POST",
        body: JSON.stringify({
          expectedRevision,
          press,
          label: press,
          patches,
        }),
      });
      expect(res.status, res.text).toBe(200);
      const written = JSON.parse(res.text) as { ok: boolean; revision: number };
      expect(written.ok, res.text).toBe(true);
      return written.revision;
    };
    const sheetAction = async (key: "sheet.plan" | "sheet.apply", revision: number) => {
      const id = randomUUID();
      const res = await send(human, `${host.baseUrl}/actions`, {
        method: "POST",
        body: JSON.stringify({
          id,
          key,
          target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
          input: { work: { key: ductsKey, revision } },
        }),
      });
      expect(res.status, `${key}: ${res.text}`).toBe(202);
      return id;
    };
    const db = new DatabaseSync(host.dbPath);
    const edits = () =>
      (
        db
          .prepare(
            `SELECT e.revision, e.record_json FROM work_edit e JOIN subject s ON s.id = e.subject_id
             WHERE s.kind = 'duct-systems' ORDER BY e.ord`,
          )
          .all() as { revision: number; record_json: string }[]
      ).map((row) => ({
        revision: row.revision,
        record: JSON.parse(row.record_json) as {
          kind: string;
          actor: { kind: string; thread?: string };
          press?: string;
          receipt?: string;
          consumedBy?: string;
          changes: { path: string[] }[];
        },
      }));
    const workDigest = () =>
      JSON.stringify([
        db.prepare("SELECT revision, doc_json FROM subject WHERE kind = 'duct-systems'").all(),
        edits(),
      ]);
    const storedReceipt = (id: string) => {
      const row = db.prepare("SELECT revision, receipt_json FROM command WHERE id = ?").get(id) as
        | { revision: number; receipt_json: string }
        | undefined;
      return (
        row && {
          revision: row.revision,
          receipt: JSON.parse(row.receipt_json) as {
            state: string;
            retirements: unknown;
            steps: { key: string; state: string }[];
          },
        }
      );
    };
    try {
      await settle(host.runs.open(peaRun, [], false));
      const ws = host.readRuntime.workspace!;
      const by = await localWriter(host.runs);
      expect((await ws.start(bindWork("fans", DOC_KEY), {}, by, randomUUID())).ok).toBe(true);
      expect((await ws.start(ductsKey, {}, by, randomUUID())).ok).toBe(true);

      // Both requests send the same forged author. The door partitions the read by the
      // authenticated caller and the step must still be the one that caller actually saw.
      const timeline = async (caller: typeof human | typeof pea) => {
        const res = await send(caller, `${host.baseUrl}/pe/reads/value`, {
          method: "POST",
          body: JSON.stringify({
            read: "work.timeline",
            args: { works: [ductsKey], by: workAuthor(human)!.key },
          }),
        });
        expect(res.status, res.text).toBe(200);
        return workTimelineSchema.parse(JSON.parse(res.text).value);
      };
      const undoDisplayed = async (expected: unknown) => {
        const res = await send(human, applyUrl.replace("/apply?", "/history?"), {
          method: "POST",
          body: JSON.stringify({ works: [ductsKey], direction: "undo", expected }),
        });
        expect(res.status, res.text).toBe(200);
        return JSON.parse(res.text) as unknown;
      };
      await stage(human, "first", [{ path: A, value: { value: { table: "CD3-21" } } }]);
      const displayed = (await timeline(human)).undo;
      expect(displayed).toMatchObject({ label: "first" });
      expect((await timeline(pea)).undo).toBeNull();
      const moved = await stage(human, "second", [
        { path: B, value: { value: { table: "CD3-9" } } },
      ]);
      expect(await undoDisplayed(displayed)).toMatchObject({ ok: false, code: "stale_revision" });
      expect((await current()).revision).toBe(moved);
      expect(await undoDisplayed((await timeline(human)).undo)).toMatchObject({ ok: true });
      expect(await undoDisplayed(displayed)).toMatchObject({ ok: true });

      // A verified Page at the core seam can stage a duct rule the Sheet can read.
      // Its initiating thread cannot claim the step.
      const page = await settle(
        writer({
          requestId: randomUUID(),
          readOnly: false,
          caller: { kind: "page", page: "page:@tools/pages/ducts", initiator: pea },
        }).pipe(Effect.provideService(RunRegistry, host.runs)),
      );
      const pageEdit = await ws.write(ductsKey, ductsKey.route, page, {
        kind: "apply",
        press: "page",
        expectedRevision: (await current()).revision,
        patches: [{ path: A, value: { value: { table: "CD3-21" } } }],
      });
      expect(pageEdit).toMatchObject({
        ok: true,
        doc: { rules: { "elbow-round-smooth": { edit: { by: "page" } } } },
      });
      const pagePlan = await sheetAction("sheet.plan", (await current()).revision);
      expect((await settle(host.journal.wait(pagePlan))).state).toBe("succeeded");
      expect((await timeline(pea)).undo).toBeNull();
      const offered = await ws.timeline([ductsKey], workAuthor(page.caller)!.key);
      expect(await ws.step([ductsKey], page, "undo", offered.undo!)).toMatchObject({ ok: true });

      // 1. The person stages two rule tables in one edit, and the Sheet plans them.
      const staged = await stage(human, "press-w5-stage", [
        { path: A, value: { value: { table: "CD3-21" } } },
        { path: B, value: { value: { table: "CD3-9" } } },
      ]);
      const planId = await sheetAction("sheet.plan", staged);
      expect((await settle(host.journal.wait(planId))).state).toBe("succeeded");

      // 2. sheet.apply binds at `staged`; while Revit holds the write, Pea edits B past `consumedAt`.
      let release = () => {};
      applyGate = new Promise<void>((resolve) => (release = resolve));
      const reached = new Promise<void>((resolve) => (applyReached = resolve));
      const applyId = await sheetAction("sheet.apply", staged);
      await reached;
      const later = await stage(pea, "press-w5-later", [
        { path: B, value: { value: { table: "CD3-12" } } },
      ]);
      expect(later).toBeGreaterThan(staged);
      release();
      const settled = await settle(host.journal.wait(applyId));
      expect(settled.state, JSON.stringify(settled)).toBe("succeeded");

      // (a) The receipt names what the run confirmed it consumed: never "none".
      expect(settled.retirements).toEqual([
        { work: ductsKey, route: "duct-systems", paths: [A, B] },
      ]);

      // (b) The consumed rung is gone; the edit made after consumption survives.
      const after = await current();
      expect(after.doc.rules?.["elbow-round-smooth"]?.edit ?? null).toBeNull();
      expect(after.doc.rules?.["elbow-rect-smooth"]?.edit?.value).toEqual({ table: "CD3-12" });
      const rows = edits();
      const retire = rows.findLast((row) => row.record.kind === "retire")!;
      expect(retire.record.receipt).toBe(applyId);
      expect(retire.record.changes.map((change) => change.path)).toEqual([A]);

      // (c) The consumed edit carries the receipt, and the person's undo of it is refused.
      const stagedEdit = rows.find((row) => row.record.press === "press-w5-stage")!;
      expect(stagedEdit.revision).toBe(staged);
      expect(stagedEdit.record.consumedBy).toBe(applyId);
      expect(stagedEdit.record.actor.kind).toBe("human");
      // (e) Pea's own write is stamped with Pea as the actor, its thread included.
      const laterEdit = rows.find((row) => row.record.press === "press-w5-later")!;
      expect(laterEdit.record.actor).toMatchObject({ kind: "pea", thread: peaRun.thread });
      expect(laterEdit.record.consumedBy).toBeUndefined();
      const ack = (await ws.view(ductsKey, "duct-systems"))!.history!.acks.find(
        (entry) => entry.revision === staged,
      )!;
      expect(ack.receiptId ?? stagedEdit.record.consumedBy).toBe(applyId);
      const undo = await send(human, applyUrl, {
        method: "POST",
        body: JSON.stringify({
          kind: "restore",
          restoreOf: staged,
          press: "press-w5-undo",
          expectedRevision: after.revision,
          patches: ack.inverse,
        }),
      });
      const undone = JSON.parse(undo.text) as { ok?: boolean; error?: string };
      expect(undone.ok, undo.text).not.toBe(true);
      expect(undo.text).toMatch(/applied|consumed/i);
      expect((await current()).revision).toBe(after.revision);

      // (d) A settle transaction that fails retires nothing and records nothing: the receipt stays
      //     as its last step left it, and Work keeps every cell and every edit.
      const restaged = await stage(human, "press-w5-restage", [
        { path: A, value: { value: { table: "CD3-21" } } },
      ]);
      const replanId = await sheetAction("sheet.plan", restaged);
      expect((await settle(host.journal.wait(replanId))).state).toBe("succeeded");
      const before = workDigest();
      let resume = () => {};
      applyGate = new Promise<void>((resolve) => (resume = resolve));
      const arrived = new Promise<void>((resolve) => (applyReached = resolve));
      const abortedId = await sheetAction("sheet.apply", restaged);
      await arrived;
      // Armed only once Revit holds the write: the next retire insert, in the settle, fails.
      db.exec(`CREATE TRIGGER w5_abort_retire BEFORE INSERT ON work_edit
        WHEN json_extract(NEW.record_json, '$.kind') = 'retire'
        BEGIN SELECT RAISE(ABORT, 'w5: injected settle failure'); END`);
      let armed = true;
      try {
        resume();
        // The step settles in its own transaction; the settle that follows it fails whole.
        const landed = (row: ReturnType<typeof storedReceipt>) =>
          row?.receipt.steps.some(
            (step) => step.key === "ducts.apply" && step.state === "succeeded",
          );
        let last = storedReceipt(abortedId);
        for (let i = 0; i < 200 && !landed(last); i++) {
          await new Promise((r) => setTimeout(r, 10));
          last = storedReceipt(abortedId);
        }
        expect(landed(last), "the Revit step settled before the window").toBe(true);
        await new Promise((r) => setTimeout(r, 500));
        const held = storedReceipt(abortedId)!;
        expect(held).toEqual(last);
        expect(held.receipt).toMatchObject({ state: "running", retirements: "undecided" });
        expect(workDigest()).toBe(before);
        expect((await current()).doc.rules?.["elbow-round-smooth"]?.edit?.value).toEqual({
          table: "CD3-21",
        });
        // The settle already ran and failed, rather than not having run yet: with the fault gone,
        // nothing retries it in this process, so the row and Work stay exactly as they were.
        db.exec("DROP TRIGGER w5_abort_retire");
        armed = false;
        await new Promise((r) => setTimeout(r, 500));
        expect(storedReceipt(abortedId)).toEqual(held);
        expect(workDigest()).toBe(before);
      } finally {
        if (armed) db.exec("DROP TRIGGER w5_abort_retire");
      }
    } finally {
      db.close();
      await host.close();
    }
  });
  test("W5 Save As (P-115): applyDocumentLineage rekeys every route's Work, or refuses an occupied destination and moves nothing", async () => {
    const host = await bootLiveHost({
      exchange: (_sessionId, request) => {
        const body = request.body ? (JSON.parse(request.body) as Record<string, unknown>) : {};
        return jsonReply({ requestId: body.requestId, key: body.key, verdict: "ok", result: {} });
      },
    });
    const db = new DatabaseSync(host.dbPath, { readOnly: true });
    const rows = () =>
      JSON.stringify([
        db.prepare("SELECT kind, scope_key, revision, doc_json FROM subject ORDER BY id").all(),
        db.prepare("SELECT subject_id, revision, record_json FROM work_edit ORDER BY id").all(),
        db.prepare("SELECT lineage_id FROM document_lineage ORDER BY lineage_id").all(),
      ]);
    const vacant = (route: string, document: DocumentKey) =>
      db
        .prepare("SELECT revision, doc_json FROM subject WHERE kind = ? AND scope_key = ?")
        .get(route, `${route}/document:${document}`) as
        | { revision: number; doc_json: string }
        | undefined;
    try {
      const ws = host.readRuntime.workspace!;
      const by = await localWriter(host.runs);
      const OTHER = documentKeySchema.parse("doc-w5-save-as-other");
      const THIRD = documentKeySchema.parse("doc-w5-save-as-third");
      for (const route of ["fans", "duct-systems"])
        expect((await ws.start(bindWork(route, DOC_KEY), {}, by, randomUUID())).ok).toBe(true);
      const ducts = bindWork("duct-systems", DOC_KEY);
      const staged = await ws.write(ducts, "duct-systems", by, {
        kind: "apply",
        expectedRevision: (await ws.view(ducts, "duct-systems"))!.revision,
        press: "press-w5-save-as",
        label: "Stage a rule table before Save As",
        patches: [
          { path: ["rules", "elbow-round-smooth", "edit"], value: { value: { table: "CD3-21" } } },
        ],
      });
      if (!staged.ok) throw Error(`staging refused: ${JSON.stringify(staged)}`);

      // 1. Another Work already holds the destination for one route: nothing moves, for any route.
      expect((await ws.start(bindWork("duct-systems", OTHER), {}, by, randomUUID())).ok).toBe(true);
      const before = rows();
      let published = 0;
      const occupied = await ws
        .applyDocumentLineage(
          [{ id: "lin-occupied#1", from: DOC_KEY, to: OTHER }],
          () => published++,
        )
        .then(
          () => null,
          (error: unknown) => error,
        );
      expect(occupied).toBeInstanceOf(SaveAsOccupied);
      expect((occupied as SaveAsOccupied).routes).toEqual(["duct-systems"]);
      expect(rows()).toBe(before);
      expect(published).toBe(0);

      // 2. A free destination: every route's Work moves with its edits; each source is left vacant.
      const history = (await ws.view(ducts, "duct-systems"))!.history!.acks;
      await ws.applyDocumentLineage(
        [{ id: "lin-free#1", from: DOC_KEY, to: THIRD }],
        () => published++,
      );
      expect(published).toBe(1);
      const moved = (await ws.view(bindWork("duct-systems", THIRD), "duct-systems"))!;
      expect(moved.doc).toMatchObject({
        rules: { "elbow-round-smooth": { edit: { value: { table: "CD3-21" } } } },
      });
      expect(moved.history!.acks.map((ack) => [ack.revision, ack.press])).toEqual(
        history.map((ack) => [ack.revision, ack.press]),
      );
      expect((await ws.view(bindWork("fans", THIRD), "fans"))!.revision).toBe(1);
      for (const route of ["fans", "duct-systems"]) {
        const left = vacant(route, DOC_KEY)!;
        expect(left.doc_json).toBe("null");
        expect(left.revision).toBeGreaterThan(route === "fans" ? 1 : staged.revision);
      }
    } finally {
      db.close();
      await host.close();
    }
  });
});
