import {
  HOST_CONTEXT_HEADER,
  HOST_CONTEXT_VARIABLE,
  hostProcessIdentity,
  PE_MCP_PATH,
} from "@pe/host-contracts/contracts";
import { HOST_CONTRACT_VERSION } from "../src/build-stamp.ts";
import {
  type ServiceHostHandle,
  serviceCredentials,
} from "@pe/host-contracts/node/service-credentials";
/**
 * Zero-mock live-integrity falsifiers for `w1-b1-caller-host-owns-do`:
 * 1. Trap 1: Admitted mutations run 100% in-process with ZERO loopback HTTP, ZERO `/ops` /
 *    `revit.commands.list` fetches, and ZERO `content.read`/`build` catalog enrichment.
 * 2. Trap 3: A Page cannot obtain the Autodesk token (`aps.auth.token`) at any door; the other
 *    operations it once could not run answer through its door; `/call` stays read-only.
 * 3. Trap 4 (P-107): Read-only external MCP clients whose label is NOT `"t3-client"` (and T3
 *    client turns) fail closed on `pe_do` mutations while still answering `pe_read`.
 * 4. Trap 5: Pea Stop preserves `runRef` across in-process Host Do for BOTH `op:scripting.execute`
 *    AND named `script:@<pod>/...` — cancelling in-flight native work and refusing the next attempt.
 * 5. Trap 6: CLI retry-by-id runs caller-authorized journal recovery BEFORE target resolution,
 *    preflight, and script lookup for BOTH `pea host call --action-id` AND `pea script execute
 *    --action-id` even after document reopen (new opening fence), refuses cross-caller recovery,
 *    and enforces detached/unacknowledged resend semantics (`ADMISSION_RESEND_HEADER`).
 * 6. Trap 7: Documentless calls never auto-pick active document, SDK session selector resolves,
 *    and admitted Pea lifecycle acts (`instances.save` central/self, `instances.close`,
 *    `instances.stop`, `instances.reset`, `instances.restart`) reach SDK dispatch with exact
 *    target/arguments, persisted SQLite rows, and zero extra guard-only `doc list` spawns.
 */
import { NodeHttpServer } from "@effect/platform-node";
import {
  ADMISSION_RESEND_HEADER,
  canonicalRouteInput,
  documentKeySchema,
  type CapabilityActOutcome,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import { execFile as execFileCb } from "node:child_process";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  request as nodeHttpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

import { reveal } from "@pe/host-contracts/credential-read";

import { productRoot, stateTree } from "@pe/host-contracts/node/service-identity";
import {
  ActionJournal,
  AuthorityDb,
  RevitFleet,
  RevitTransport,
  RunRegistry,
  sha256Hex,
  workAuthor,
  type RevitSessionRef,
  type WireRequest,
} from "@pe/host-core";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";
import { PeaCliCommands, peDo, processToolHost, ScriptingTools } from "@pe/mcps";
import { Context, Deferred, Effect, Layer, Queue, Scope, Stream } from "effect";
import { HttpRouter } from "effect/http";
import { describe, expect, test } from "vite-plus/test";
import { cliDo } from "../../../packages/mcps/src/shared/scripting.ts";
import { mkdtempSync as makeIsolatedTempDir } from "../../../tests/isolated-home/storage.ts";
import { makePeAppLayer } from "../src/app.ts";
import { desktopHostLayer } from "../src/compose.ts";
import {
  desktopPeDbPath,
  resolveDesktopHostConfig,
  toDesktopCapabilities,
  type DesktopHostConfigValue,
} from "../src/desktop-config.ts";
import type { T3McpSession, T3PluginAuthResult } from "../src/local/plugin-types.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import type { DesktopReadRuntime } from "../src/reads/desktop-reads.ts";
import { settle } from "./effect-test.ts";

const DOC_KEY: DocumentKey = documentKeySchema.parse("doc-b1-caller-ownership");
const SESSION_ID = "revit-b1-session";
const SDK_SESSION_ID = "sdk-b1-session";
const encoder = new TextEncoder();

type TestWireReply = { readonly status: number; readonly body: Uint8Array };
type ExchangeFn = (
  sessionId: string,
  request: WireRequest,
) => Effect.Effect<TestWireReply> | TestWireReply;

const jsonReply = (payload: unknown, status = 200): TestWireReply => ({
  status,
  body: encoder.encode(JSON.stringify(payload)),
});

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
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === "string") headers[k.toLowerCase()] = v;
            else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(", ");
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

const makeSessionRef = (): RevitSessionRef => ({
  sessionId: SESSION_ID,
  process: { id: process.pid, startUtcUnixMs: 1_700_000_000_000, instanceId: "inst-b1" },
  year: 2026,
  sdkSessionId: SDK_SESSION_ID,
  buildStamp: "b1-test",
  selector: { lane: "dev", serviceName: "b1-test", sourceRoot: null, installedRoot: null },
});

async function bootHost(options: {
  readonly isolatedRoot?: string;
  readonly authenticateRequest?: (req: IncomingMessage) => Promise<T3PluginAuthResult>;
  readonly exchange: ExchangeFn;
  readonly mcpSessions?: ReadonlyMap<string, T3McpSession>;
  readonly setupHomes?: (homes: {
    userHome: string;
    stateDir: string;
    isolatedRoot: string;
  }) => void;
  readonly onRequest?: (req: IncomingMessage, res: ServerResponse) => boolean;
  readonly projectHome?: string | null;
  readonly revitState?: (homes: {
    isolatedRoot: string;
    stateDir: string;
  }) => DesktopHostConfigValue["revitState"];
}) {
  const isolatedRoot =
    options.isolatedRoot ?? makeIsolatedTempDir(join(tmpdir(), "pe-b1-host-do-"));
  const stateDir = join(isolatedRoot, "state");
  const userHome = join(isolatedRoot, "user-home");
  const firmHome = join(isolatedRoot, "shared-drive", "Software", "Pe.Tools");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(userHome, { recursive: true });
  mkdirSync(firmHome, { recursive: true });
  options.setupHomes?.({ userHome, stateDir, isolatedRoot });

  const prevProductHome = process.env.PE_TOOLS_PRODUCT_HOME;
  const prevSharedRoot = process.env.PE_TOOLS_SHARED_ROOT;
  const prevRuntimeRoot = process.env.PE_HOST_RUNTIME_ROOT;
  process.env.PE_TOOLS_PRODUCT_HOME = userHome;
  process.env.PE_TOOLS_SHARED_ROOT = firmHome;
  process.env.PE_HOST_RUNTIME_ROOT = stateDir;

  const baseOwnership = resolveDesktopHostConfig();
  const hostOwnership: DesktopHostConfigValue = {
    ...baseOwnership,
    rootPath: stateDir,
    stateTree: () => stateTree(stateDir),
    ...(options.revitState ? { revitState: options.revitState({ isolatedRoot, stateDir }) } : {}),
  };
  const scope = Scope.makeUnsafe();
  const server = createServer();
  let port = 0;
  const handle = Deferred.makeUnsafe<ServiceHostHandle>();
  const readRuntime: DesktopReadRuntime = {};
  const dbPath = desktopPeDbPath(hostOwnership);
  const sseQueue = await settle(Queue.unbounded<string>());

  let sseSeq = 0;
  let currentFence = { incarnationId: "inc-b1", openId: "open-b1-1", keyEpoch: 1 };
  const makeDocFrame = (fence = currentFence, changeRevision = 1, event?: string, empty = false) =>
    JSON.stringify({
      ...(event ? { event } : {}),
      incarnationId: fence.incarnationId,
      seq: sseSeq,
      documents: empty
        ? []
        : [
            {
              openId: fence.openId,
              key: DOC_KEY,
              source: DOC_KEY,
              fence,
              title: "Hospital.rvt",
              path: "/models/Hospital.rvt",
              isActive: true,
              isFamilyDocument: false,
              changeRevision,
              projectHome: options.projectHome ?? null,
            },
          ],
    });
  await settle(Queue.offer(sseQueue, makeDocFrame()));

  const rosterQueue = await settle(
    Queue.unbounded<{
      readonly sessions: ReadonlyArray<RevitSessionRef>;
      readonly complete: true;
    }>(),
  );
  await settle(Queue.offer(rosterQueue, { sessions: [makeSessionRef()], complete: true }));
  const transportLayer = Layer.succeed(
    RevitTransport,
    RevitTransport.of({
      roster: Stream.fromQueue(rosterQueue),
      events: () => Stream.fromQueue(sseQueue),
      exchange: (sessionId, request) => {
        const res = options.exchange(sessionId, request);
        return Effect.isEffect(res) ? res : Effect.succeed(res);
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
      principalVerifier: {
        authenticateRequest: options.authenticateRequest,
        port: () => port,
        resolveMcpSession: options.mcpSessions
          ? async (bearer: string) => options.mcpSessions!.get(bearer)
          : undefined,
      },
    },
  });

  const { routes, services } = makePeAppLayer(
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
  server.on("request", (req, res) => {
    if (options.onRequest?.(req, res)) return;
    handler(req, res);
  });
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
  if (!claimed.claimed) throw new Error("Failed to claim isolated test service host");
  Deferred.doneUnsafe(handle, Effect.succeed(claimed.handle));

  const fleet = Context.get(serviceContext, RevitFleet);
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const roster = await settle(fleet.roster);
    if (roster.sessions.length > 0 && roster.documents.some((d) => d.act.key === DOC_KEY)) break;
    await new Promise((r) => setTimeout(r, 20));
  }

  const reopenDocument = async (nextOpenId: string, nextEpoch: number) => {
    sseSeq += 1;
    currentFence = { incarnationId: "inc-b1", openId: nextOpenId, keyEpoch: nextEpoch };
    await settle(Queue.offer(sseQueue, makeDocFrame(currentFence, 1, "snapshot")));
    const waitUntil = Date.now() + 5_000;
    while (Date.now() < waitUntil) {
      const roster = await settle(fleet.roster);
      if (
        roster.documents.length === 1 &&
        roster.documents[0]?.act.key === DOC_KEY &&
        roster.documents[0]?.act.fence.openId === nextOpenId
      )
        return currentFence;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`Timed out waiting for reopened fence ${nextOpenId}`);
  };

  const closeDocuments = async () => {
    sseSeq += 1;
    await settle(Queue.offer(sseQueue, makeDocFrame(currentFence, 1, "snapshot", true)));
    const waitUntil = Date.now() + 5_000;
    while (Date.now() < waitUntil) {
      const roster = await settle(fleet.roster);
      if (roster.documents.length === 0) return;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error("Timed out waiting for documents to close");
  };

  const setSessions = async (sessions: ReadonlyArray<RevitSessionRef>) => {
    await settle(Queue.offer(rosterQueue, { sessions, complete: true }));
    const wantIds = sessions
      .map((s) => s.sessionId)
      .sort()
      .join(",");
    const waitUntil = Date.now() + 5_000;
    while (Date.now() < waitUntil) {
      const roster = await settle(fleet.roster);
      if (
        roster.sessions
          .map((s) => s.sessionId)
          .sort()
          .join(",") === wantIds
      )
        return;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`Timed out waiting for sessions [${wantIds}]`);
  };

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    serviceName: hostOwnership.serviceName,
    isolatedRoot,
    stateDir,
    userHome,
    dbPath,
    fleet,
    journal: Context.get(serviceContext, ActionJournal),
    runs: Context.get(serviceContext, RunRegistry),
    authorityDb: Context.get(serviceContext, AuthorityDb),
    currentFence: () => currentFence,
    reopenDocument,
    closeDocuments,
    setSessions,
    close: async () => {
      await claimed.handle.release();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await settle(Scope.close(scope, { _tag: "Success", value: undefined } as never));
      if (prevProductHome === undefined) delete process.env.PE_TOOLS_PRODUCT_HOME;
      else process.env.PE_TOOLS_PRODUCT_HOME = prevProductHome;
      if (prevSharedRoot === undefined) delete process.env.PE_TOOLS_SHARED_ROOT;
      else process.env.PE_TOOLS_SHARED_ROOT = prevSharedRoot;
      if (prevRuntimeRoot === undefined) delete process.env.PE_HOST_RUNTIME_ROOT;
      else process.env.PE_HOST_RUNTIME_ROOT = prevRuntimeRoot;
      closeSharedPeDb(dbPath);
    },
  };
}

async function openMcpSession(
  baseUrl: string,
  headers: Record<string, string>,
  clientName = "test-mcp-client",
) {
  const initRes = await rawHttp(`${baseUrl}${PE_MCP_PATH}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: clientName, version: "1.0.0" },
      },
    }),
  });
  expect(initRes.status, initRes.text).toBe(200);
  const sessionId = initRes.headers["mcp-session-id"];
  expect(sessionId).toBeTruthy();

  let nextId = 2;
  const callTool = async (name: string, args: Record<string, unknown>) => {
    const res = await rawHttp(`${baseUrl}${PE_MCP_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": sessionId!,
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextId++,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    expect(res.status, res.text).toBe(200);
    const rpc = JSON.parse(res.text) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
      error?: unknown;
    };
    const text = rpc.result?.content?.[0]?.text ?? "";
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = { raw: text };
    }
    return { isError: Boolean(rpc.result?.isError || parsed.isError), parsed, text };
  };

  return { sessionId: sessionId!, callTool };
}

function defaultScriptExchange(
  dispatched: Array<{ key: string; requestId: string; body: unknown }>,
) {
  return (_sessionId: string, request: WireRequest): TestWireReply => {
    const body = request.body ? JSON.parse(request.body) : {};
    const opKey = String(body.key ?? body.operationKey ?? "");
    const requestId = String(body.requestId ?? randomUUID());
    dispatched.push({ key: opKey, requestId, body: body.body ?? body.request });
    if (opKey === "host.ops.catalog") {
      return jsonReply({
        requestId,
        key: opKey,
        verdict: "ok",
        result: {
          hostContractVersion: HOST_CONTRACT_VERSION,
          keys: [
            "host.ops.catalog",
            "scripting.execute",
            "revit.context.summary",
            "revit.apply.command.execute",
          ],
        },
      });
    }
    if (opKey === "scripting.execute") {
      return jsonReply({
        requestId,
        key: opKey,
        verdict: "ok",
        touched: { kind: "wrote", created: [], modified: [42], deleted: [] },
        result: {
          status: "Succeeded",
          output: `ran:${requestId}`,
          diagnostics: [],
          revitVersion: "2026",
          targetFramework: "net8.0-windows",
          executionId: requestId,
        },
      });
    }
    if (opKey === "revit.context.summary") {
      return jsonReply({
        requestId,
        key: opKey,
        verdict: "ok",
        result: { documentTitle: "Hospital.rvt", activeViewName: "Level 1" },
      });
    }
    return jsonReply({ requestId, key: opKey, verdict: "ok", result: {} });
  };
}

describe("B1 Host-owns-Do caller ownership & trap falsifiers (zero mocks)", () => {
  test("Trap 1: admitted mutation runs purely in-process with zero loopback HTTP, zero /ops enrichment, and zero content.read/build calls", async () => {
    const dispatched: Array<{ key: string; requestId: string; body: unknown }> = [];
    const host = await bootHost({ exchange: defaultScriptExchange(dispatched) });
    const loopbackFetches: string[] = [];
    const requests = channel("undici:request:create");
    const observe = (msg: unknown) => {
      const { request } = msg as { request: { origin: string; path: string } };
      const url = new URL(request.path, request.origin);
      if (
        ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
        url.hostname.endsWith(".pe.invalid")
      )
        loopbackFetches.push(`${url.origin}${url.pathname}`);
    };
    requests.subscribe(observe);
    const cliCtx = mintContext({ kind: "human", via: "cli" });
    try {
      // On a fresh boot, content.build() has not materialized the projected skills tree yet.
      const projectedSkillsDir = stateTree(host.stateDir).agent;
      expect(existsSync(projectedSkillsDir)).toBe(false);

      const actRes = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: reveal(cliCtx),
        },
        body: JSON.stringify({
          key: "op:scripting.execute",
          target: { kind: "document", key: DOC_KEY },
          input: {
            scriptContent: 'WriteLine("no-enrichment");',
          },
        }),
      });
      expect(actRes.status, actRes.text).toBe(200);
      const outcome = JSON.parse(actRes.text) as CapabilityActOutcome;
      expect(outcome.kind).toBe("executed");
      if (outcome.kind === "executed" && outcome.result.kind === "receipt") {
        expect(outcome.result.receipt.state).toBe("succeeded");
      }

      // Zero loopback HTTP / *.pe.invalid calls inside Host during admitted mutation.
      expect(loopbackFetches).toEqual([]);
      // Zero revit.commands.list or catalog enrichment calls on the wire.
      expect(dispatched.some((d) => d.key === "revit.commands.list")).toBe(false);
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(1);
      // Zero content.read / content.build calls during admitted mutation (skills dir still unbuilt!).
      expect(existsSync(projectedSkillsDir)).toBe(false);

      // Non-vacuity check: calling GET /pe/capabilities DOES trigger content.read/build and creates skills/.
      const capRes = await rawHttp(`${host.baseUrl}/pe/capabilities`, {
        headers: { [HOST_CONTEXT_HEADER]: reveal(cliCtx) },
      });
      expect(capRes.status).toBe(200);
      expect(existsSync(projectedSkillsDir)).toBe(true);
    } finally {
      requests.unsubscribe(observe);
      retireContext(cliCtx);
      await host.close();
    }
  });

  test("Trap 3: a Page cannot obtain the Autodesk token at any door, runs other ops, and /call refuses mutations", async () => {
    const dispatched: Array<{ key: string; requestId: string; body: unknown }> = [];
    const host = await bootHost({ exchange: defaultScriptExchange(dispatched) });
    const humanCtx = mintContext({ kind: "human", via: "local" });
    try {
      // Publish a real Page through /actions and wait for completion.
      const pubId = randomUUID();
      const pubRes = await rawHttp(`${host.baseUrl}/actions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: reveal(humanCtx),
        },
        body: JSON.stringify({
          id: pubId,
          key: "page.publish",
          target: { kind: "host" },
          input: {
            kind: "page",
            slug: "door-witness",
            title: "Door Witness",
            html: "<!doctype html><html><body>ok</body></html>",
          },
        }),
      });
      expect([200, 202], pubRes.text).toContain(pubRes.status);
      const pubReceipt = await settle(host.journal.wait(pubId));
      expect(pubReceipt.state).toBe("succeeded");

      const pageHeaders = {
        "content-type": "application/json",
        "x-pe-page": "door-witness",
        [HOST_CONTEXT_HEADER]: reveal(humanCtx),
      };
      const post = (path: string, body: unknown, headers: Record<string, string> = pageHeaders) =>
        rawHttp(host.baseUrl + path, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        });
      const token = await post("/pe/do", { key: "op:aps.auth.token" });
      expect(JSON.parse(token.text)).toMatchObject({
        kind: "refused",
        code: "grant.context-cannot-hold",
      });
      expect((await post("/call", { key: "aps.auth.token" })).status).toBe(403);
      // Reach input validation without invoking the native sign-in helper.
      expect((await post("/call", { key: "aps.auth.status", request: 42 })).status).toBe(400);
      for (const slug of ["", "bad/slug", "door-witness, other", "a--b--c"]) {
        const bad = await post(
          "/call",
          { key: "host.status" },
          { ...pageHeaders, "x-pe-page": slug },
        );
        expect(bad.status, bad.text).toBe(400);
      }
      const anon = await post("/call", { key: "host.status" }, { "x-pe-page": "door-witness" });
      expect(anon.status, anon.text).toBe(401);
      const opaque = await post(
        "/call",
        { key: "host.status" },
        { origin: "null", "x-pe-page": "door-witness" },
      );
      expect(opaque.status).toBe(403);
      // 2b. Reads the Page door once refused now answer through it.
      for (const [opKey, input] of [
        ["op:pointers.list", { thread: "t" }],
        ["op:settings.tiers.read", { owner: "toolbar" }],
      ] as const) {
        const res = await rawHttp(`${host.baseUrl}/pe/do`, {
          method: "POST",
          headers: pageHeaders,
          body: JSON.stringify({ key: opKey, input }),
        });
        expect(res.status, `${opKey}: ${res.text}`).toBe(200);
        expect((JSON.parse(res.text) as CapabilityActOutcome).kind, opKey).toBe("executed");
      }

      // 3. Allowed documentless read (op:host.status) succeeds through /pe/do on a document-bound Page.
      const statusActRes = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: pageHeaders,
        body: JSON.stringify({ key: "op:host.status", input: {} }),
      });
      expect(statusActRes.status, statusActRes.text).toBe(200);
      const statusOutcome = JSON.parse(statusActRes.text) as CapabilityActOutcome;
      expect(statusOutcome.kind).toBe("executed");

      // 4. Raw mutation sent to read-only /call is refused.
      const callMutRes = await rawHttp(`${host.baseUrl}/call`, {
        method: "POST",
        headers: pageHeaders,
        body: JSON.stringify({
          key: "scripting.execute",
          request: { scriptContent: 'WriteLine("nope");' },
        }),
      });
      expect(callMutRes.status, callMutRes.text).toBe(409);
      expect(callMutRes.text).toContain("operation.mutation");
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(0);
    } finally {
      retireContext(humanCtx);
      await host.close();
    }
  });

  test("Trap 4 (P-107): read-only external MCP client (label != 't3-client') fails closed on pe_do mutation while pe_read still works", async () => {
    const dispatched: Array<{ key: string; requestId: string; body: unknown }> = [];
    const host = await bootHost({ exchange: defaultScriptExchange(dispatched) });
    try {
      // Unpaired external MCP client with custom label (NOT "t3-client") -> readOnly: true!
      const mcp = await openMcpSession(host.baseUrl, {}, "custom-readonly-agent");

      // 1. pe_do mutation MUST fail closed with zero Revit dispatches and zero DB rows.
      const doRes = await mcp.callTool("pe_do", {
        key: "op:scripting.execute",
        documentKey: DOC_KEY,
        input: { scriptContent: 'WriteLine("p107");' },
      });
      expect(doRes.isError).toBe(true);
      expect(doRes.text).toMatch(/read-only|auth\.read-only|403/i);
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(0);

      const db = new DatabaseSync(host.dbPath, { readOnly: true });
      try {
        const count = db.prepare("SELECT COUNT(*) AS n FROM command").get() as { n: number };
        expect(count.n).toBe(0);
      } finally {
        db.close();
      }

      // 2. pe_read on a read-only op (op:host.status) STILL works for this read-only client.
      const readRes = await mcp.callTool("pe_read", { key: "op:host.status" });
      expect(readRes.isError, readRes.text).toBe(false);
      expect(readRes.parsed.ok).toBe(true);
    } finally {
      await host.close();
    }
  });

  test("Pages and a person keep separate undo histories after SQLite reopens", async () => {
    const start = (isolatedRoot?: string) =>
      bootHost({ isolatedRoot, exchange: defaultScriptExchange([]) });
    let host = await start();
    const context = mintContext({ kind: "human", via: "cli" });
    const route = (suffix = "") => `/pe/route-state/takeoffs${suffix}?target=${DOC_KEY}`;
    const call = async (slug: string, path: string, body?: unknown) => {
      const result = await rawHttp(host.baseUrl + path, {
        headers: {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: reveal(context),
          ...(slug && { "x-pe-page": slug }),
        },
        ...(body !== undefined && { method: "POST", body: JSON.stringify(body) }),
      });
      expect(result.status, result.text).toBe(200);
      return JSON.parse(result.text);
    };
    try {
      for (const [expectedRevision, slug] of ["first", "kit--second", ""].entries())
        await call(slug, route("/apply"), {
          expectedRevision,
          press: randomUUID(),
          patches: [
            { path: ["edits", slug || "person", "edit"], value: { value: slug || "person" } },
          ],
        });
      await host.close();
      host = await start(host.isolatedRoot);
      const db = new DatabaseSync(host.dbPath, { readOnly: true });
      try {
        expect(
          db
            .prepare("SELECT by FROM work_edit ORDER BY ord")
            .all()
            .map((row) => row.by),
        ).toEqual([
          workAuthor({ kind: "page", page: "page:@pages/first" })!.key,
          workAuthor({ kind: "page", page: "page:@kit/pages/second" })!.key,
          workAuthor({ kind: "human", via: "cli" })!.key,
        ]);
      } finally {
        db.close();
      }
      const restored = await call("first", route());
      expect(restored.doc.edits.first.edit.value).toBe("first");
      const works = [restored.handle.key];
      const timeline = await call("first", "/pe/reads/value", {
        read: "work.timeline",
        args: { works },
      });
      await call("first", route("/history"), {
        direction: "undo",
        works,
        expected: timeline.value.undo,
      });
      const { doc } = await call("first", route());
      expect(doc.edits.first?.edit).toBeUndefined();
      expect(doc.edits["kit--second"].edit.value).toBe("kit--second");
      expect(doc.edits.person.edit.value).toBe("person");
    } finally {
      retireContext(context);
      await host.close();
    }
  });

  test("paired owners discover Work, read its graph and undo and redo their own edits across HTTP, MCP and SQLite reopen", async () => {
    const target = { documentKey: DOC_KEY, session: SESSION_ID };
    const devices = { first: "a".repeat(64), second: "b".repeat(64) };
    const start = (isolatedRoot?: string) =>
      bootHost({
        isolatedRoot,
        exchange: defaultScriptExchange([]),
        authenticateRequest: async (req) => {
          const profile = req.headers["x-test-auth"];
          const sessionKind = "dpop-access-token";
          if (profile === "first" || profile === "second")
            return {
              kind: "authenticated",
              role: "owner",
              sessionKind,
              pairingId: devices[profile],
            };
          if (profile === "guest" || profile === "client")
            return { kind: "authenticated", role: profile, sessionKind, pairingId: "c".repeat(64) };
          return { kind: "absent" };
        },
      });
    let host = await start();
    const headers = (profile: string) => ({
      "x-test-auth": profile,
      "content-type": "application/json",
    });
    const route = (suffix = "") => `/pe/route-state/takeoffs${suffix}?target=${DOC_KEY}`;
    const direct = (profile: string, path: string, body?: unknown) =>
      rawHttp(host.baseUrl + path, {
        headers: headers(profile),
        ...(body !== undefined && { method: "POST", body: JSON.stringify(body) }),
      });
    const patches = (room: string) => [{ path: ["edits", room, "edit"], value: { value: room } }];
    const read = async () => {
      const result = await direct("second", route());
      expect(result.status, result.text).toBe(200);
      return JSON.parse(result.text);
    };
    const edit = (room: string, expectedRevision: number) => ({
      patches: patches(room),
      expectedRevision,
      press: randomUUID(),
    });
    const viaMcp = (
      owner: Awaited<ReturnType<typeof openMcpSession>>,
      room: string,
      expectedRevision: number,
    ) =>
      owner.callTool("pe_do", {
        key: "route:takeoffs.edit",
        ...target,
        expectedRevision,
        input: { patches: patches(room) },
      });
    const workRows = (route: string) =>
      expect.arrayContaining(
        ["", ".edit", ".history"].map((suffix) =>
          expect.objectContaining({ key: "route:" + route + suffix }),
        ),
      );
    try {
      expect((await direct("guest", route())).status).toBe(403);
      expect((await direct("client", route())).status).toBe(200);
      expect((await direct("client", route("/apply"), edit("one", 0))).status).toBe(403);
      const unpaired = await openMcpSession(host.baseUrl, {});
      const denied = await viaMcp(unpaired, "one", 0);
      expect(denied.parsed, denied.text).toMatchObject({
        ok: false,
        result: { isError: true, refusal: { code: "auth.read-only" } },
      });
      expect((await read()).revision).toBe(0);
      const first = await openMcpSession(host.baseUrl, headers("first"));
      const second = await openMcpSession(host.baseUrl, headers("second"));
      // pe_find has no target, so document Work appears on the scoped catalog only.
      for (const owner of [first, second]) {
        const found = await owner.callTool("pe_find", { query: "settings", kind: "route-doc" });
        expect(found.parsed.matches, found.text).toEqual(workRows("settings"));
      }
      const catalog = await direct(
        "first",
        `/pe/capabilities?target=${DOC_KEY}&session=${SESSION_ID}`,
      );
      expect(catalog.status).toBe(200);
      expect(JSON.parse(catalog.text).capabilities).toEqual(workRows("takeoffs"));
      const applied = await direct("first", route("/apply"), edit("one", 0));
      expect(applied.status, applied.text).toBe(200);
      expect(await read()).toMatchObject({
        revision: 1,
        doc: { edits: { one: { edit: { by: "device", value: "one" } } } },
      });
      const view = await second.callTool("pe_read", { key: "route:takeoffs", ...target });
      expect(view.parsed, view.text).toMatchObject({
        ok: true,
        result: {
          revision: 1,
          doc: { edits: { one: { edit: { value: "one" } } } },
          graph: {
            key: "takeoffs",
            fields: { views: { schema: { type: "array", items: { type: "string" } } } },
            verbs: { "takeoffs.adopt": { key: "op:takeoffs.adopt", input: { type: "object" } } },
          },
        },
      });
      const workInput = [
        "result",
        "graph",
        "verbs",
        "takeoffs.adopt",
        "input",
        "properties",
        "work",
      ];
      expect(view.parsed).toHaveProperty([...workInput, "required"], ["key", "revision"]);
      expect(view.parsed).toHaveProperty(
        [...workInput, "properties", "key", "properties", "route", "const"],
        "takeoffs",
      );
      const written = await viaMcp(second, "two", 1);
      expect(written.parsed, written.text).toMatchObject({ ok: true });
      const third = await viaMcp(first, "three", 2);
      expect(third.parsed, third.text).toMatchObject({ ok: true });
    } finally {
      await host.close();
    }
    const db = new DatabaseSync(host.dbPath, { readOnly: true });
    try {
      const by = db
        .prepare("SELECT by FROM work_edit ORDER BY ord")
        .all()
        .map((row) => row.by);
      expect(new Set(by).size).toBe(2);
      expect(by).toEqual(
        [devices.first, devices.second, devices.first].map(
          (device) => workAuthor({ kind: "human", via: "tailnet", device })!.key,
        ),
      );
    } finally {
      db.close();
    }
    host = await start(host.isolatedRoot);
    try {
      const restored = await read();
      expect(restored).toMatchObject({
        revision: 3,
        doc: {
          edits: {
            one: { edit: { by: "device", value: "one" } },
            two: { edit: { by: "device", value: "two" } },
            three: { edit: { by: "device", value: "three" } },
          },
        },
      });
      const works = [restored.handle.key];
      const first = await openMcpSession(host.baseUrl, headers("first"));
      const second = await openMcpSession(host.baseUrl, headers("second"));
      const reopened = await first.callTool("pe_read", { key: "route:takeoffs", ...target });
      expect(reopened.parsed, reopened.text).toMatchObject({
        ok: true,
        result: { revision: 3, doc: restored.doc, graph: { key: "takeoffs" } },
      });
      const history = async (
        owner: typeof first,
        direction: "undo" | "redo",
        expectedRevision: number,
      ) => {
        const response = await owner.callTool("pe_do", {
          key: "route:takeoffs.history",
          ...target,
          expectedRevision,
          input: { direction },
        });
        expect(response.parsed, response.text).toMatchObject({ ok: true });
        const current = await read();
        expect(current.revision).toBe(expectedRevision + 1);
        return current.doc.edits;
      };
      // Each pairing gets its own undo stack, even with the same MCP client name.
      const undone = await history(second, "undo", 3);
      expect(undone.two?.edit).toBeUndefined();
      expect(undone.one.edit.value).toBe("one");
      expect(undone.three.edit.value).toBe("three");
      const next = await history(first, "undo", 4);
      expect(next.three?.edit).toBeUndefined();
      expect(next.one.edit.value).toBe("one");
      const redone = await history(second, "redo", 5);
      expect(redone.two.edit.value).toBe("two");
      expect(redone.three?.edit).toBeUndefined();
      expect(await history(first, "redo", 6)).toEqual(restored.doc.edits);

      const step = async (profile: string) => {
        const timeline = await direct(profile, "/pe/reads/value", {
          read: "work.timeline",
          args: { works },
        });
        expect(timeline.status, timeline.text).toBe(200);
        const undo = await direct(profile, route("/history"), {
          direction: "undo",
          works,
          expected: JSON.parse(timeline.text).value.undo,
        });
        expect(undo.status, undo.text).toBe(200);
        return read();
      };
      // Direct undo for those pairings must restore the same cells as MCP.
      const after = await step("second");
      expect(after.revision).toBe(8);
      expect(after.doc.edits).toEqual(undone);
      const beforeFirst = await step("first");
      expect(beforeFirst.revision).toBe(9);
      expect(beforeFirst.doc.edits).toEqual(next);
      const final = await step("first");
      expect(final.revision).toBe(10);
      expect(final.doc.edits.one?.edit).toBeUndefined();
    } finally {
      await host.close();
    }
  });

  test("Trap 5: Pea Stop preserves runRef across Host Do for BOTH op:scripting.execute AND named script:@<pod>/...", async () => {
    let holdGate: Deferred.Deferred<void> | null = null;
    let inFlightSeen: Deferred.Deferred<string> | null = null;
    const cancelledRequestIds: string[] = [];
    const scriptDispatches: string[] = [];

    const mcpSessions = new Map<string, T3McpSession>([
      [
        "pea-stop-turn-1",
        {
          thread: "thr-stop-op",
          turn: "turn-stop-1",
          stopRequested: false,
          ancestors: [],
          initiatingRole: "owner",
        },
      ],
      [
        "pea-stop-turn-2",
        {
          thread: "thr-stop-script",
          turn: "turn-stop-2",
          stopRequested: false,
          ancestors: [],
          initiatingRole: "owner",
        },
      ],
    ]);

    const host = await bootHost({
      mcpSessions,
      setupHomes: ({ userHome }) => {
        const podDir = join(userHome, "Pods", "stop-pod");
        mkdirSync(join(podDir, "src"), { recursive: true });
        writeFileSync(
          join(podDir, "pod.json"),
          JSON.stringify({
            id: "stop-pod",
            title: "Stop Pod",
            entrypoints: [{ sourcePath: "src/Mutate.cs", name: "Mutate" }],
          }),
        );
        writeFileSync(join(podDir, "src", "Mutate.cs"), 'WriteLine("named-pod-script");\n');
      },
      exchange: (_sessionId, request) => {
        if (request.path.endsWith("/cancel")) {
          const match = /\/op\/([^/]+)\/cancel$/.exec(request.path);
          if (match?.[1]) cancelledRequestIds.push(match[1]);
          if (holdGate) Deferred.doneUnsafe(holdGate, Effect.void);
          return jsonReply({ cancelled: true });
        }
        const body = request.body ? JSON.parse(request.body) : {};
        const opKey = String(body.key ?? body.operationKey ?? "");
        const requestId = String(body.requestId ?? randomUUID());
        if (opKey === "host.ops.catalog") {
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: {
              hostContractVersion: HOST_CONTRACT_VERSION,
              keys: ["host.ops.catalog", "scripting.execute"],
            },
          });
        }
        if (opKey === "scripting.execute") {
          scriptDispatches.push(requestId);
          if (holdGate && inFlightSeen) {
            const gate = holdGate;
            Deferred.doneUnsafe(inFlightSeen, Effect.succeed(requestId));
            return Effect.gen(function* () {
              yield* Deferred.await(gate);
              return jsonReply(
                {
                  requestId,
                  key: opKey,
                  verdict: "cancelled",
                  error: "Cancelled by Stop",
                },
                200,
              );
            });
          }
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: { status: "Succeeded", output: "ok", diagnostics: [], executionId: requestId },
          });
        }
        return jsonReply({ requestId, key: opKey, verdict: "ok", result: {} });
      },
    });

    try {
      // --- Sub-case A: op:scripting.execute ---
      await settle(host.runs.open({ thread: "thr-stop-op", turn: "turn-stop-1" }, [], false));
      const mcpA = await openMcpSession(host.baseUrl, { authorization: "Bearer pea-stop-turn-1" });
      holdGate = Deferred.makeUnsafe<void>();
      inFlightSeen = Deferred.makeUnsafe<string>();
      const inFlightA = mcpA.callTool("pe_do", {
        key: "op:scripting.execute",
        documentKey: DOC_KEY,
        input: { scriptContent: 'WriteLine("in-flight-op");' },
      });
      const reqIdA = await settle(Deferred.await(inFlightSeen));
      await settle(
        host.runs.apply({ type: "stop-requested", thread: "thr-stop-op", turn: "turn-stop-1" }),
      );
      const settledA = await inFlightA;
      expect(cancelledRequestIds).toContain(reqIdA);
      expect(settledA.parsed.ok).toBe(false);

      // Next op:scripting.execute attempt on the stopped run MUST be refused with 0 new dispatches.
      holdGate = null;
      inFlightSeen = null;
      const beforeAfterStopA = scriptDispatches.length;
      const nextA = await mcpA.callTool("pe_do", {
        key: "op:scripting.execute",
        documentKey: DOC_KEY,
        input: { scriptContent: 'WriteLine("after-stop-op");' },
      });
      expect(nextA.isError || nextA.parsed.ok === false).toBe(true);
      expect(scriptDispatches.length).toBe(beforeAfterStopA);

      // --- Sub-case B: named script:@stop-pod/src/Mutate.cs ---
      await settle(host.runs.open({ thread: "thr-stop-script", turn: "turn-stop-2" }, [], false));
      const mcpB = await openMcpSession(host.baseUrl, { authorization: "Bearer pea-stop-turn-2" });
      holdGate = Deferred.makeUnsafe<void>();
      inFlightSeen = Deferred.makeUnsafe<string>();
      const inFlightB = mcpB.callTool("pe_do", {
        key: "script:@stop-pod/src/Mutate.cs",
        documentKey: DOC_KEY,
      });
      const reqIdB = await settle(Deferred.await(inFlightSeen));
      await settle(
        host.runs.apply({ type: "stop-requested", thread: "thr-stop-script", turn: "turn-stop-2" }),
      );
      const settledB = await inFlightB;
      expect(cancelledRequestIds).toContain(reqIdB);
      expect(settledB.parsed.ok).toBe(false);

      // Next script:@stop-pod/src/Mutate.cs attempt on the stopped run MUST be refused with 0 new dispatches.
      holdGate = null;
      inFlightSeen = null;
      const beforeAfterStopB = scriptDispatches.length;
      const nextB = await mcpB.callTool("pe_do", {
        key: "script:@stop-pod/src/Mutate.cs",
        documentKey: DOC_KEY,
      });
      expect(nextB.isError || nextB.parsed.ok === false).toBe(true);
      expect(scriptDispatches.length).toBe(beforeAfterStopB);
    } finally {
      await host.close();
    }
  });

  test("Trap 6: CLI retry-by-id (pea host call + pea script execute) recovers original receipt across document reopen, refuses foreign caller, and honors resend fence", async () => {
    const dispatched: Array<{ key: string; requestId: string; body: unknown }> = [];
    const host = await bootHost({ exchange: defaultScriptExchange(dispatched) });
    const cliCtx = mintContext({ kind: "human", via: "cli" });
    const cliToken = reveal(cliCtx);
    let localCtx: ReturnType<typeof mintContext> | undefined;
    const prevHostCtx = process.env[HOST_CONTEXT_VARIABLE];
    process.env[HOST_CONTEXT_VARIABLE] = cliToken;

    try {
      // --- Sub-case A: pea host call --action-id across document reopen ---
      const callActionId = randomUUID();
      const cli = new PeaCliCommands({ hostBaseUrl: host.baseUrl });
      const callCmd = cli.hostCommand().subCommands!.call!;
      const capturedLogs: string[] = [];
      const origLog = console.log;
      console.log = (...args: unknown[]) => capturedLogs.push(args.map(String).join(" "));
      try {
        await callCmd.run!({
          values: {
            host: host.baseUrl,
            key: "scripting.execute",
            documentKey: DOC_KEY,
            actionId: callActionId,
            request: JSON.stringify({
              scriptContent: 'WriteLine("cli-call-retry");',
            }),
          },
        } as never);
      } finally {
        console.log = origLog;
      }
      const firstCallOutcome = JSON.parse(capturedLogs.at(-1)!) as CapabilityActOutcome;
      expect(firstCallOutcome.kind).toBe("executed");
      const firstReceipt =
        firstCallOutcome.kind === "executed" && firstCallOutcome.result.kind === "receipt"
          ? firstCallOutcome.result.receipt
          : null;
      expect(firstReceipt?.id).toBe(callActionId);
      expect(firstReceipt?.state).toBe("succeeded");
      const dispatchesAfterCall1 = dispatched.filter((d) => d.key === "scripting.execute").length;
      expect(dispatchesAfterCall1).toBe(1);

      // Reopen the document with a BRAND NEW opening fence!
      await host.reopenDocument("open-b1-reopened-2", 2);

      // Retry pea host call with the SAME --action-id -> MUST recover original receipt with 0 new dispatches!
      capturedLogs.length = 0;
      console.log = (...args: unknown[]) => capturedLogs.push(args.map(String).join(" "));
      try {
        await callCmd.run!({
          values: {
            host: host.baseUrl,
            key: "scripting.execute",
            documentKey: DOC_KEY,
            actionId: callActionId,
            request: JSON.stringify({
              scriptContent: 'WriteLine("cli-call-retry");',
            }),
          },
        } as never);
      } finally {
        console.log = origLog;
      }
      const recoveredCallOutcome = JSON.parse(capturedLogs.at(-1)!) as CapabilityActOutcome;
      expect(recoveredCallOutcome.kind).toBe("executed");
      const recoveredReceipt =
        recoveredCallOutcome.kind === "executed" && recoveredCallOutcome.result.kind === "receipt"
          ? recoveredCallOutcome.result.receipt
          : null;
      expect(recoveredReceipt?.id).toBe(callActionId);
      expect(recoveredReceipt?.state).toBe("succeeded");
      if (recoveredReceipt?.state === "succeeded" && firstReceipt?.state === "succeeded") {
        expect(recoveredReceipt.result).toEqual(firstReceipt.result);
      }
      expect(dispatched.filter((d) => d.key === "scripting.execute").length).toBe(
        dispatchesAfterCall1,
      );

      // --- Sub-case B: dedicated pea script execute --action-id across document reopen ---
      const scriptActionId = randomUUID();
      const firstScriptResult = await ScriptingTools.fromContext({
        hostBaseUrl: host.baseUrl,
        workspaceKey: "default",
        documentKey: DOC_KEY,
        actionId: scriptActionId,
      }).execute({
        scriptContent: 'WriteLine("cli-script-retry");',
      });
      const dispatchesAfterScript1 = dispatched.filter((d) => d.key === "scripting.execute").length;
      expect(dispatchesAfterScript1).toBe(2);

      // Reopen the document AGAIN with a third opening fence!
      await host.reopenDocument("open-b1-reopened-3", 3);

      const recoveredScriptResult = await ScriptingTools.fromContext({
        hostBaseUrl: host.baseUrl,
        workspaceKey: "default",
        documentKey: DOC_KEY,
        actionId: scriptActionId,
      }).execute({
        scriptContent: 'WriteLine("cli-script-retry");',
      });
      expect(recoveredScriptResult).toEqual(firstScriptResult);
      expect(dispatched.filter((d) => d.key === "scripting.execute").length).toBe(
        dispatchesAfterScript1,
      );

      // --- Sub-case C: detached/unacknowledged resend with ADMISSION_RESEND_HEADER ---
      const resendId = randomUUID();
      const sentAt = new Date().toISOString();
      const resend1 = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: cliToken,
          [ADMISSION_RESEND_HEADER]: sentAt,
        },
        body: JSON.stringify({
          id: resendId,
          key: "op:scripting.execute",
          target: { kind: "document", key: DOC_KEY },
          input: { scriptContent: 'WriteLine("resend-once");' },
        }),
      });
      expect(resend1.status, resend1.text).toBe(200);
      expect((JSON.parse(resend1.text) as CapabilityActOutcome).kind).toBe("executed");
      expect(dispatched.filter((d) => d.key === "scripting.execute").length).toBe(3);

      // Resending the same original ID + ADMISSION_RESEND_HEADER recovers without re-dispatching.
      const resend2 = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: cliToken,
          [ADMISSION_RESEND_HEADER]: sentAt,
        },
        body: JSON.stringify({
          id: resendId,
          key: "op:scripting.execute",
          target: { kind: "document", key: DOC_KEY },
          input: { scriptContent: 'WriteLine("resend-once");' },
        }),
      });
      expect(resend2.status, resend2.text).toBe(200);
      expect(dispatched.filter((d) => d.key === "scripting.execute").length).toBe(3);

      // Future-dated unacknowledged resend (>5m ahead) MUST be refused `journal.future-send` with 0 dispatches!
      const futureRes = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: cliToken,
          [ADMISSION_RESEND_HEADER]: new Date(Date.now() + 10 * 60_000).toISOString(),
        },
        body: JSON.stringify({
          id: randomUUID(),
          key: "op:scripting.execute",
          target: { kind: "document", key: DOC_KEY },
          input: {
            scriptContent: 'WriteLine("future-resend");',
          },
        }),
      });
      expect(futureRes.status).toBe(200);
      const futureOutcome = JSON.parse(futureRes.text) as CapabilityActOutcome;
      expect(futureOutcome.kind).toBe("refused");
      if (futureOutcome.kind === "refused") {
        expect(futureOutcome.code).toBe("journal.future-send");
      }
      expect(dispatched.filter((d) => d.key === "scripting.execute").length).toBe(3);

      // --- Sub-case D: cross-caller recovery by ID MUST be refused ---
      localCtx = mintContext({ kind: "human", via: "local" });
      const foreignRes = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: reveal(localCtx),
        },
        body: JSON.stringify({
          id: callActionId,
          key: "op:scripting.execute",
          target: { kind: "document", key: DOC_KEY },
          input: {
            scriptContent: 'WriteLine("cli-call-retry");',
          },
        }),
      });
      expect(foreignRes.status, foreignRes.text).toBe(200);
      const foreignOutcome = JSON.parse(foreignRes.text) as CapabilityActOutcome;
      expect(foreignOutcome.kind).toBe("refused");
      if (foreignOutcome.kind === "refused") {
        expect(foreignOutcome.code).toBe("context.foreign-caller");
      }
    } finally {
      if (prevHostCtx === undefined) delete process.env[HOST_CONTEXT_VARIABLE];
      else process.env[HOST_CONTEXT_VARIABLE] = prevHostCtx;
      retireContext(cliCtx);
      if (localCtx) retireContext(localCtx);
      await host.close();
    }
  });

  test("Trap 7 & B1-06: no active-document fallback, SDK session selector resolves, and real production Pea instances.save/close/stop/reset/restart dispatch to SDK with exact target/args and no extra doc list", async () => {
    const dispatched: Array<{ key: string; requestId: string; body: unknown }> = [];
    const processStartUtc = new Date(1_700_000_000_000).toISOString();
    const peaBearer = "b1-06-pea-held-token";
    let sdkMutationLog = "";
    let docListLog = "";
    let receiptPath = "";
    const host = await bootHost({
      exchange: defaultScriptExchange(dispatched),
      mcpSessions: new Map<string, T3McpSession>([
        [
          peaBearer,
          {
            thread: "thr-b1-06-held",
            turn: "turn-b1-06-held",
            stopRequested: false,
            ancestors: [],
            initiatingRole: "owner",
          },
        ],
      ]),
      revitState: ({ isolatedRoot }) => {
        const fakeBin = join(isolatedRoot, "fake-bin");
        mkdirSync(fakeBin, { recursive: true });
        sdkMutationLog = join(isolatedRoot, "sdk-mutations.log");
        writeFileSync(sdkMutationLog, "");
        docListLog = join(isolatedRoot, "sdk-doc-list.log");
        writeFileSync(docListLog, "");
        receiptPath = join(isolatedRoot, "receipt.json");
        const fakeDotnet = join(fakeBin, "dotnet");
        writeFileSync(
          fakeDotnet,
          `#!${process.execPath}
const fs = require("node:fs");
const argv = process.argv.slice(2);
const args = argv.join(" ");
const pid = ${process.pid};
const startUtc = ${JSON.stringify(processStartUtc)};
const reqIdx = argv.indexOf("--request-id");
const requestId = reqIdx >= 0 ? argv[reqIdx + 1] : null;
const env = (result) => ({
  binary: { assembly: null, hostExecutable: null, informationalVersion: "0.1.0-beta.242", origin: "checkout", sha256: null },
  command: { commandManifest: null, commandRoot: process.cwd(), commandRule: "checkout", cwd: process.cwd() },
  contract: { hash: "8e0437cb81519163c407924e78ebdb12d59225e153148408f8c3ee957bc5c3a4", sdkVersion: "0.1.0-beta.242" },
  diagnostics: [],
  effect: null,
  exitCode: 0,
  guide: "",
  nextSteps: [],
  related: [],
  resolved: {
    buildStamp: "b1-test",
    how: null,
    id: ${JSON.stringify(SDK_SESSION_ID)},
    installedRoot: null,
    observedAtUtc: startUtc,
    origin: "checkout",
    payload: null,
    pid,
    processStartUtc: startUtc,
    sourceRoot: null
  },
  result
});
const docInfo = {
  centralFreshnessAtObservation: null,
  centralPath: "\\\\server\\central\\Hospital.rvt",
  changeRevision: 1,
  fence: { incarnationId: "inc-b1", openId: "open-b1-1", keyEpoch: 1 },
  hosts: null,
  isActive: true,
  isCloud: false,
  isDetached: false,
  isFamily: false,
  isWorkshared: true,
  key: ${JSON.stringify(DOC_KEY)},
  kind: "project",
  modelGuid: null,
  observedAtUtc: startUtc,
  openId: "open-b1-1",
  path: "/models/Hospital.rvt",
  persistence: null,
  projectGuid: null,
  region: null,
  source: null,
  stamp: { isModified: true },
  supportedActions: null,
  title: "Hospital.rvt",
  window: null
};
if (args.includes("doc list")) {
  fs.appendFileSync(${JSON.stringify(docListLog)}, JSON.stringify(argv) + "\\n");
  process.stdout.write(JSON.stringify(env({
    state: "ok",
    documents: [docInfo]
  })));
  process.exit(0);
}
if (args.includes("session list")) {
  process.stdout.write(JSON.stringify(env({
    sessions: [{
      case: "controlled-active",
      id: ${JSON.stringify(SDK_SESSION_ID)},
      custody: "controlled",
      detail: "ok",
      dialogs: null,
      execution: { allowed: true, code: null, detail: null },
      observedAtUtc: startUtc,
      origin: "checkout",
      project: "/models/Hospital.rvt",
      worktree: process.cwd(),
      year: 2026,
      shape: { payload: "checkout", posture: "foreground", purpose: "interactive", quarantine: false, reload: "hot" },
      bridge: {
        bridge: "ready",
        documents: [docInfo],
        lineage: null,
        modal: null,
        phase: "ready",
        privateBytes: null,
        queue: null,
        sessionDescriptor: ${JSON.stringify(SESSION_ID)},
        unresponsive: false
      },
      process: { pid, processStartUtc: startUtc, executable: "Revit.exe" },
      receipt: {
        payload: "checkout",
        buildStamp: "b1-test",
        generationId: "gen-1",
        generationRoot: process.cwd(),
        overridePath: null,
        receiptPath: ${JSON.stringify(receiptPath)}
      }
    }],
    processReadErrors: [],
    unreadableReceipts: []
  })));
  process.exit(0);
}
if (
  args.includes("doc save") ||
  args.includes("doc close") ||
  args.includes("session stop") ||
  args.includes("session reset") ||
  args.includes("session hr")
) {
  fs.appendFileSync(${JSON.stringify(sdkMutationLog)}, JSON.stringify(argv) + "\\n");
  process.stdout.write(JSON.stringify(env({ state: "ok", requestId })));
  process.exit(0);
}
process.exit(1);
`,
        );
        chmodSync(fakeDotnet, 0o755);
        const sessionFilesRoot = join(isolatedRoot, "sdk", "files");
        const sdkEnv = {
          PE_SESSION_FILES_ROOT: sessionFilesRoot,
          PE_SESSION_REGISTRY_ROOT: join(isolatedRoot, "sdk", "registry"),
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        };
        return {
          kind: "isolated" as const,
          recentsFile: join(isolatedRoot, "recents.json"),
          sessionFilesRoot,
          sdkEnv,
        };
      },
    });
    const cliCtx = mintContext({ kind: "human", via: "cli" });
    try {
      // 1. Documentless call to a document-needing op refuses target.missing (never auto-picks active doc).
      const missingTargetRes = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: reveal(cliCtx),
        },
        body: JSON.stringify({
          key: "op:scripting.execute",
          input: { scriptContent: 'WriteLine("no-target");' },
        }),
      });
      expect(missingTargetRes.status).toBe(200);
      const missingOutcome = JSON.parse(missingTargetRes.text) as CapabilityActOutcome;
      expect(missingOutcome.kind).toBe("refused");
      if (missingOutcome.kind === "refused") expect(missingOutcome.code).toBe("target.missing");
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(0);

      // 2. SDK session selector resolves cleanly through Host Do.
      const sdkRes = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: reveal(cliCtx),
        },
        body: JSON.stringify({
          key: "op:bridge.sessions.summary",
          target: { kind: "sdk-session", selection: { id: SDK_SESSION_ID } },
          input: {},
        }),
      });
      expect(sdkRes.status, sdkRes.text).toBe(200);
      expect((JSON.parse(sdkRes.text) as CapabilityActOutcome).kind).toBe("executed");

      // 3. Real production Pea lifecycle acts via POST /pe/mcp pe_do -> POST /pe/do ->
      //    command-registry -> instances-actions -> ActionJournal now reach SDK dispatch
      //    with exact target/arguments, persisted SQLite rows, and zero extra doc list spawns!
      const dbRead = new DatabaseSync(host.dbPath, { readOnly: true });
      const countRows = () => ({
        cmds: (dbRead.prepare("SELECT COUNT(*) AS n FROM command").get() as { n: number }).n,
        attempts: (dbRead.prepare("SELECT COUNT(*) AS n FROM op_attempt").get() as { n: number }).n,
      });
      const beforeCounts = countRows();
      writeFileSync(docListLog, "");
      const readSdkCalls = () =>
        readFileSync(sdkMutationLog, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as string[]);
      const readSelectionDocListCalls = () =>
        readFileSync(docListLog, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as string[])
          .filter((argv) => argv.includes("--id") && argv.includes(SDK_SESSION_ID)).length;
      try {
        const mcp = await openMcpSession(host.baseUrl, { authorization: `Bearer ${peaBearer}` });
        const sessionPayload = {
          selection: { id: SDK_SESSION_ID },
          process: { pid: process.pid, processStartUtc, executable: "Revit.exe" },
        };
        const docPayload = { key: DOC_KEY, fence: host.currentFence() };

        // Reject missing or invalid `unsaved` on `instances.restart` BEFORE SQLite allocation or SDK dispatch!
        for (const bad of [
          { label: "instances.restart missing unsaved", input: { session: sessionPayload } },
          {
            label: "instances.restart invalid unsaved",
            input: { session: sessionPayload, unsaved: "drop" },
          },
        ]) {
          const badRes = await mcp.callTool("pe_do", {
            key: "op:instances.restart",
            target: { id: SDK_SESSION_ID },
            input: bad.input,
          });
          expect(badRes.isError, `${bad.label}: ${badRes.text}`).toBe(true);
        }
        expect(countRows()).toEqual(beforeCounts);
        expect(readSdkCalls()).toHaveLength(0);
        expect(readSelectionDocListCalls()).toBe(0);

        const cases: ReadonlyArray<{
          label: string;
          args: Record<string, unknown>;
          expectArgv: readonly string[];
          expectUnsaved?: "keep" | "discard";
          forbidArgv?: readonly string[];
          expectedDocListTotal: number;
        }> = [
          {
            label: "instances.save central (synchronize)",
            args: {
              key: "op:instances.save",
              documentKey: DOC_KEY,
              input: {
                session: sessionPayload,
                document: docPayload,
                to: { kind: "central", comment: "pea sync" },
              },
            },
            expectArgv: [
              "doc",
              "save",
              "--id",
              SDK_SESSION_ID,
              "--doc",
              "open-b1-1",
              "--central",
              "--comment",
              "pea sync",
              "--expect-session",
              receiptPath,
            ],
            expectedDocListTotal: 1,
          },
          {
            label: "instances.save self (overwrite)",
            args: {
              key: "op:instances.save",
              documentKey: DOC_KEY,
              input: { session: sessionPayload, document: docPayload, to: { kind: "self" } },
            },
            expectArgv: [
              "doc",
              "save",
              "--id",
              SDK_SESSION_ID,
              "--doc",
              "open-b1-1",
              "--expect-session",
              receiptPath,
            ],
            forbidArgv: ["--central", "--out"],
            expectedDocListTotal: 2,
          },
          {
            label: "instances.close unsaved discard",
            args: {
              key: "op:instances.close",
              documentKey: DOC_KEY,
              input: { session: sessionPayload, document: docPayload, unsaved: "discard" },
            },
            expectArgv: [
              "doc",
              "close",
              "--id",
              SDK_SESSION_ID,
              "--doc",
              "open-b1-1",
              "--expect-session",
              receiptPath,
            ],
            expectUnsaved: "discard",
            expectedDocListTotal: 3,
          },
          {
            label: "instances.stop unsaved discard",
            args: {
              key: "op:instances.stop",
              target: { id: SDK_SESSION_ID },
              input: { session: sessionPayload, unsaved: "discard", force: false },
            },
            expectArgv: [
              "session",
              "stop",
              "--id",
              SDK_SESSION_ID,
              "--expect-session",
              receiptPath,
            ],
            expectUnsaved: "discard",
            expectedDocListTotal: 3,
          },
          {
            label: "instances.reset unsaved discard",
            args: {
              key: "op:instances.reset",
              target: { id: SDK_SESSION_ID },
              input: { session: sessionPayload, unsaved: "discard", restart: false },
            },
            expectArgv: [
              "session",
              "reset",
              "--id",
              SDK_SESSION_ID,
              "--expect-session",
              receiptPath,
            ],
            expectUnsaved: "discard",
            expectedDocListTotal: 3,
          },
          {
            label: "instances.restart unsaved keep",
            args: {
              key: "op:instances.restart",
              target: { id: SDK_SESSION_ID },
              input: { session: sessionPayload, unsaved: "keep" },
            },
            expectArgv: [
              "session",
              "hr",
              "--id",
              SDK_SESSION_ID,
              "--restart",
              "--expect-session",
              receiptPath,
            ],
            expectUnsaved: "keep",
            expectedDocListTotal: 3,
          },
          {
            label: "instances.restart unsaved discard",
            args: {
              key: "op:instances.restart",
              target: { id: SDK_SESSION_ID },
              input: { session: sessionPayload, unsaved: "discard" },
            },
            expectArgv: [
              "session",
              "hr",
              "--id",
              SDK_SESSION_ID,
              "--restart",
              "--expect-session",
              receiptPath,
            ],
            expectUnsaved: "discard",
            expectedDocListTotal: 3,
          },
        ];

        for (const [idx, c] of cases.entries()) {
          const res = await mcp.callTool("pe_do", c.args);
          expect(res.isError, `${c.label}: ${res.text}`).toBeFalsy();
          expect(
            (res.parsed as { refusal?: unknown }).refusal,
            `${c.label}: ${res.text}`,
          ).toBeUndefined();
          const calls = readSdkCalls();
          expect(calls, c.label).toHaveLength(idx + 1);
          expect(calls[idx], c.label).toEqual(expect.arrayContaining([...c.expectArgv]));
          if (c.expectUnsaved) {
            const flagPositions = calls[idx]!.flatMap((token, i) =>
              token === "--unsaved" ? [i] : [],
            );
            expect(flagPositions, c.label).toHaveLength(1);
            expect(calls[idx]![flagPositions[0]! + 1], c.label).toBe(c.expectUnsaved);
          }
          for (const forbidden of c.forbidArgv ?? []) {
            expect(calls[idx], c.label).not.toContain(forbidden);
          }
          expect(readSelectionDocListCalls(), c.label).toBe(c.expectedDocListTotal);
        }
        const afterCounts = countRows();
        expect(afterCounts.cmds).toBe(beforeCounts.cmds + cases.length);
        expect(afterCounts.attempts).toBe(beforeCounts.attempts + cases.length);
        expect(dispatched.filter((d) => d.key !== "project.home.get")).toHaveLength(0);
      } finally {
        dbRead.close();
      }
    } finally {
      retireContext(cliCtx);
      await host.close();
    }
  });

  test("B1-01 (Falsifier a): lost TCP ack + restart + journal discard resends persisted firstSentAt from do-outbox for pea host call (incl. named script:@ in full mode & legacy non-UUID) and pea script execute, keeping outbox intact across 3rd retry", async () => {
    const dispatched: Array<{ key: string; requestId: string; body: unknown }> = [];
    let dropDoRequests = true;
    const seenHeaders: Array<{ url: string; resend?: string; actionId?: string }> = [];
    const host = await bootHost({
      setupHomes: ({ userHome }) => {
        const podDir = join(userHome, "Pods", "b1-01-named-pod");
        mkdirSync(join(podDir, "src"), { recursive: true });
        writeFileSync(
          join(podDir, "pod.json"),
          JSON.stringify({
            id: "b1-01-named-pod",
            name: "B1-01 Named Pod",
            version: "1.0.0",
            entrypoints: [{ sourcePath: "src/Fix.cs", name: "Fix" }],
          }),
        );
        writeFileSync(join(podDir, "src", "Fix.cs"), 'WriteLine("named-full");');
      },
      exchange: defaultScriptExchange(dispatched),
      onRequest: (req) => {
        if (req.method === "POST" && req.url?.startsWith("/pe/do")) {
          const resend = req.headers[ADMISSION_RESEND_HEADER];
          const aid = req.headers["x-pe-action-id"];
          seenHeaders.push({
            url: req.url,
            resend: Array.isArray(resend) ? resend[0] : resend,
            actionId: Array.isArray(aid) ? aid[0] : aid,
          });
          if (dropDoRequests) {
            req.socket.destroy();
            return true;
          }
        }
        return false;
      },
    });
    const cliCtx = mintContext({ kind: "human", via: "cli" });
    const prevHostCtx = process.env[HOST_CONTEXT_VARIABLE];
    process.env[HOST_CONTEXT_VARIABLE] = reveal(cliCtx);
    const logs: string[] = [];
    const origLog = console.log;
    const origStdoutWrite = process.stdout.write.bind(process.stdout);
    const stdoutChunks: string[] = [];
    try {
      const discardJournal = (afterIso: string) => {
        const db = new DatabaseSync(host.dbPath);
        try {
          db.prepare("DELETE FROM command").run();
          db.prepare("DELETE FROM op_attempt").run();
          db.prepare(
            "INSERT OR REPLACE INTO kv (ns, key, value) VALUES ('meta', 'discarded_at', ?)",
          ).run(afterIso);
        } finally {
          db.close();
        }
      };
      const countCommands = () => {
        const db = new DatabaseSync(host.dbPath, { readOnly: true });
        try {
          return (db.prepare("SELECT COUNT(*) AS n FROM command").get() as { n: number }).n;
        } finally {
          db.close();
        }
      };
      const outboxDir = join(stateTree(host.stateDir).state, host.serviceName, "do-outbox");
      const listOutboxFiles = () => (existsSync(outboxDir) ? readdirSync(outboxDir) : []);

      // --- Path A: pea host call with named script:@... -> lost ack -> journal discard + doc reopen -> 2nd & 3rd retry ---
      const namedId = randomUUID();
      await expect(
        new PeaCliCommands({ hostBaseUrl: host.baseUrl, timeoutMs: 350 })
          .hostCommand()
          .subCommands.call.run({
            values: {
              host: host.baseUrl,
              key: "script:@b1-01-named-pod/src/Fix.cs",
              actionId: namedId,
              documentKey: DOC_KEY,
            },
            explicit: {},
            positionals: [],
            commandPath: ["host", "call"],
          } as never),
      ).rejects.toThrow();

      // Verify full typed Do record persisted in do-outbox!
      const namedFiles = listOutboxFiles();
      expect(namedFiles.length).toBeGreaterThanOrEqual(1);
      const savedNamed = namedFiles
        .map((f) => JSON.parse(readFileSync(join(outboxDir, f), "utf8")) as Record<string, unknown>)
        .find((r) => r.actionId === namedId);
      expect(savedNamed).toBeTruthy();
      expect((savedNamed?.request as { key?: string })?.key).toBe(
        "script:@b1-01-named-pod/src/Fix.cs",
      );

      await new Promise((r) => setTimeout(r, 20));
      const discardAtNamed = new Date().toISOString();
      discardJournal(discardAtNamed);
      await host.reopenDocument("open-b1-01-reopened", 2);
      dropDoRequests = false;

      // 2nd AND 3rd retries across simulated restarts MUST BOTH refuse journal.discarded & retain outbox!
      for (const attempt of [2, 3]) {
        const before = seenHeaders.length;
        console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
        await new PeaCliCommands({ hostBaseUrl: host.baseUrl, timeoutMs: 5_000 })
          .hostCommand()
          .subCommands.call.run({
            values: {
              host: host.baseUrl,
              key: "script:@b1-01-named-pod/src/Fix.cs",
              actionId: namedId,
              documentKey: DOC_KEY,
            },
            explicit: {},
            positionals: [],
            commandPath: ["host", "call"],
          } as never);
        console.log = origLog;
        const outcome = JSON.parse(logs.at(-1) ?? "{}") as CapabilityActOutcome;
        expect(outcome.kind, `attempt ${attempt}: ${logs.at(-1)}`).toBe("refused");
        if (outcome.kind === "refused") expect(outcome.code).toBe("journal.discarded");
        const sent = seenHeaders.slice(before).find((h) => h.resend);
        expect(sent?.resend, `attempt ${attempt} resend header`).toBe(savedNamed?.firstSentAt);
        expect(Date.parse(sent!.resend!)).toBeLessThanOrEqual(Date.parse(discardAtNamed));
      }
      expect(countCommands()).toBe(0);
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(0);

      // --- Path B: pea script execute with LEGACY NON-UUID --action-id -> lost ack -> journal discard -> 2nd & 3rd retry ---
      dropDoRequests = true;
      const legacyScriptId = "legacy-script-01";
      await expect(
        new PeaCliCommands({ hostBaseUrl: host.baseUrl, timeoutMs: 350 })
          .scriptCommand()
          .subCommands.execute.run({
            values: {
              host: host.baseUrl,
              actionId: legacyScriptId,
              documentKey: DOC_KEY,
              workspace: "default",
              scriptContent: 'WriteLine("lost-ack-legacy-script");',
              json: false,
              stdin: false,
            },
            explicit: { workspace: true },
            positionals: [],
            commandPath: ["script", "execute"],
          } as never),
      ).rejects.toThrow();

      await new Promise((r) => setTimeout(r, 20));
      const discardAtScript = new Date().toISOString();
      discardJournal(discardAtScript);
      dropDoRequests = false;

      for (const attempt of [2, 3]) {
        const before = seenHeaders.length;
        stdoutChunks.length = 0;
        process.stdout.write = ((chunk: string | Uint8Array) => {
          stdoutChunks.push(String(chunk));
          return true;
        }) as typeof process.stdout.write;
        process.exitCode = undefined;
        await new PeaCliCommands({ hostBaseUrl: host.baseUrl, timeoutMs: 5_000 })
          .scriptCommand()
          .subCommands.execute.run({
            values: {
              host: host.baseUrl,
              actionId: legacyScriptId,
              documentKey: DOC_KEY,
              workspace: "default",
              scriptContent: 'WriteLine("lost-ack-legacy-script");',
              json: true,
              stdin: false,
            },
            explicit: { workspace: true },
            positionals: [],
            commandPath: ["script", "execute"],
          } as never);
        process.stdout.write = origStdoutWrite;
        process.exitCode = undefined;
        const scriptRetryJson = JSON.parse(stdoutChunks.join("").trim()) as {
          refusal?: { code?: string };
        };
        expect(scriptRetryJson.refusal?.code, `attempt ${attempt}: ${stdoutChunks.join("")}`).toBe(
          "journal.discarded",
        );
        const sent = seenHeaders.slice(before).find((h) => h.resend);
        expect(sent?.actionId, `attempt ${attempt} legacy x-pe-action-id`).toBe(legacyScriptId);
        expect(sent?.resend).toBeTruthy();
        expect(Date.parse(sent!.resend!)).toBeLessThanOrEqual(Date.parse(discardAtScript));
      }
      expect(countCommands()).toBe(0);
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(0);
    } finally {
      console.log = origLog;
      process.stdout.write = origStdoutWrite;
      process.exitCode = undefined;
      if (prevHostCtx === undefined) delete process.env[HOST_CONTEXT_VARIABLE];
      else process.env[HOST_CONTEXT_VARIABLE] = prevHostCtx;
      retireContext(cliCtx);
      await host.close();
    }
  });

  test("B1-02 (Falsifiers b & c): SDK-selected session replays after session disconnect/replace (conflicting selector refuses action.id-reused); invisible foreign caller refuses action.id-reused without leak; visible CLI human reusing Pea ID refuses context.foreign-caller", async () => {
    const dispatched: Array<{ key: string; requestId: string; body: unknown }> = [];
    const peaBearerA = "b1-02-pea-thread-a";
    const peaBearerB = "b1-02-pea-thread-b";
    let scriptPath = "";
    const host = await bootHost({
      setupHomes: ({ userHome }) => {
        const podDir = join(userHome, "Pods", "b1-02-foreign-pod");
        mkdirSync(join(podDir, "src"), { recursive: true });
        writeFileSync(
          join(podDir, "pod.json"),
          JSON.stringify({
            id: "b1-02-foreign-pod",
            name: "B1-02 Foreign Pod",
            version: "1.0.0",
            entrypoints: [{ sourcePath: "src/Run.cs", name: "Run" }],
          }),
        );
        scriptPath = join(podDir, "src", "Run.cs");
        writeFileSync(scriptPath, 'WriteLine("foreign-script");');
      },
      mcpSessions: new Map<string, T3McpSession>([
        [
          peaBearerA,
          {
            thread: "thr-b1-02-a",
            turn: "t1",
            stopRequested: false,
            ancestors: [],
            initiatingRole: "owner",
          },
        ],
        [
          peaBearerB,
          {
            thread: "thr-b1-02-b",
            turn: "t1",
            stopRequested: false,
            ancestors: [],
            initiatingRole: "owner",
          },
        ],
      ]),
      exchange: defaultScriptExchange(dispatched),
    });
    const cliCtx = mintContext({ kind: "human", via: "cli" });
    const prevHostCtx = process.env[HOST_CONTEXT_VARIABLE];
    process.env[HOST_CONTEXT_VARIABLE] = reveal(cliCtx);
    const logs: string[] = [];
    const origLog = console.log;
    try {
      // 1. SDK-selected session mutation completes once, then we REPLACE the Revit session with a
      //    different bridge session / SDK ID -> identical retry STILL replays original receipt
      //    (0 extra dispatches, NOT action.id-reused!), while conflicting selector refuses action.id-reused!
      const sdkActionId = randomUUID();
      const sdkReqBody = JSON.stringify({
        id: sdkActionId,
        key: "op:revit.apply.parameters-service-cache.refresh",
        target: { kind: "sdk-session", selection: { id: SDK_SESSION_ID } },
        input: {},
      });
      const first = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(cliCtx) },
        body: sdkReqBody,
      });
      expect(first.status, first.text).toBe(200);
      expect((JSON.parse(first.text) as CapabilityActOutcome).kind).toBe("executed");
      expect(
        dispatched.filter((d) => d.key === "revit.apply.parameters-service-cache.refresh"),
      ).toHaveLength(1);

      // Disconnect/replace Revit session so live roster resolution for SDK_SESSION_ID would fail!
      await host.setSessions([
        {
          ...makeSessionRef(),
          sessionId: "revit-b1-replaced-session",
          sdkSessionId: "sdk-b1-replaced",
        },
      ]);

      const replay = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(cliCtx) },
        body: sdkReqBody,
      });
      expect(replay.status, replay.text).toBe(200);
      const replayOutcome = JSON.parse(replay.text) as CapabilityActOutcome;
      expect(replayOutcome.kind, replay.text).toBe("executed");
      if (replayOutcome.kind === "executed" && replayOutcome.result.kind === "receipt") {
        expect(replayOutcome.result.receipt.id).toBe(sdkActionId);
        expect(replayOutcome.result.receipt.state).toBe("succeeded");
        expect(replayOutcome.result.receipt.target).toEqual({
          kind: "session",
          session: SESSION_ID,
        });
      }
      expect(
        dispatched.filter((d) => d.key === "revit.apply.parameters-service-cache.refresh"),
      ).toHaveLength(1);

      // Conflicting SDK selector on the same actionId -> immediate action.id-reused!
      const conflictSel = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(cliCtx) },
        body: JSON.stringify({
          id: sdkActionId,
          key: "op:revit.apply.parameters-service-cache.refresh",
          target: { kind: "sdk-session", selection: { id: "sdk-other" } },
          input: {},
        }),
      });
      expect(conflictSel.status, conflictSel.text).toBe(200);
      const conflictOutcome = JSON.parse(conflictSel.text) as CapabilityActOutcome;
      expect(conflictOutcome.kind).toBe("refused");
      if (conflictOutcome.kind === "refused") expect(conflictOutcome.code).toBe("action.id-reused");

      // Restore original session and re-emit open document snapshot for step 2.
      await host.setSessions([makeSessionRef()]);
      await host.reopenDocument("open-b1-02-restored", 2);

      // 2. Invisible foreign caller: Pea Thread A runs a named script:@... action; then we CLOSE
      //    the document AND DELETE the Pod script file on disk:
      //    (i) Pea Thread B (invisible to Thread A) retries -> MUST refuse `action.id-reused`
      //        (no receipt leak, no `context.foreign-caller` oracle, no target/script lookup!).
      //    (ii) Local/CLI human (who CAN view via GET /actions?id=) reusing Pea's actionId via
      //         BOTH `POST /pe/do` AND `pea host call --action-id` -> MUST refuse `context.foreign-caller`
      //         (NEVER returning Pea's receipt as a Do replay!).
      //    (iii) Same caller (Pea Thread A) retrying after Pod source deleted on disk -> STILL replays
      //          settled receipt via `doIntentSha` BEFORE `ports.script`!
      const foreignActionId = randomUUID();
      const mcpA = await openMcpSession(host.baseUrl, { authorization: `Bearer ${peaBearerA}` });
      const runA = await mcpA.callTool("pe_do", {
        actionId: foreignActionId,
        key: "script:@b1-02-foreign-pod/src/Run.cs",
        documentKey: DOC_KEY,
      });
      expect(runA.isError, runA.text).toBe(false);

      // Close ALL open documents and DELETE the Pod script file on disk!
      await host.closeDocuments();
      rmSync(scriptPath);

      // (i) Invisible foreign caller -> action.id-reused (no existence leak!)
      const mcpB = await openMcpSession(host.baseUrl, { authorization: `Bearer ${peaBearerB}` });
      const retryB = await mcpB.callTool("pe_do", {
        actionId: foreignActionId,
        key: "script:@b1-02-foreign-pod/src/Run.cs",
        documentKey: DOC_KEY,
      });
      expect(retryB.isError, retryB.text).toBe(true);
      const refusalB = (retryB.parsed as { refusal?: { code?: string } }).refusal;
      expect(refusalB?.code, retryB.text).toBe("action.id-reused");

      // (ii) Visible CLI human via BOTH raw POST /pe/do and `pea host call` -> context.foreign-caller!
      const humanDirect = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(cliCtx) },
        body: JSON.stringify({
          id: foreignActionId,
          key: "script:@b1-02-foreign-pod/src/Run.cs",
          target: { kind: "document", key: DOC_KEY },
        }),
      });
      expect(humanDirect.status).toBe(200);
      const humanDirectOutcome = JSON.parse(humanDirect.text) as CapabilityActOutcome;
      expect(humanDirectOutcome.kind).toBe("refused");
      if (humanDirectOutcome.kind === "refused")
        expect(humanDirectOutcome.code).toBe("context.foreign-caller");

      console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
      await new PeaCliCommands({ hostBaseUrl: host.baseUrl }).hostCommand().subCommands.call.run({
        values: {
          host: host.baseUrl,
          key: "script:@b1-02-foreign-pod/src/Run.cs",
          actionId: foreignActionId,
          documentKey: DOC_KEY,
        },
        explicit: {},
        positionals: [],
        commandPath: ["host", "call"],
      } as never);
      console.log = origLog;
      const humanCliOutcome = JSON.parse(logs.at(-1) ?? "{}") as CapabilityActOutcome;
      expect(humanCliOutcome.kind, logs.at(-1)).toBe("refused");
      if (humanCliOutcome.kind === "refused")
        expect(humanCliOutcome.code).toBe("context.foreign-caller");

      // (iii) Same caller (Pea Thread A) replays settled Pod script even after doc closed & Pod deleted!
      const retryA = await mcpA.callTool("pe_do", {
        actionId: foreignActionId,
        key: "script:@b1-02-foreign-pod/src/Run.cs",
        documentKey: DOC_KEY,
      });
      expect(retryA.isError, retryA.text).toBe(false);
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(1);
    } finally {
      console.log = origLog;
      if (prevHostCtx === undefined) delete process.env[HOST_CONTEXT_VARIABLE];
      else process.env[HOST_CONTEXT_VARIABLE] = prevHostCtx;
      retireContext(cliCtx);
      await host.close();
    }
  });

  test("B1-03: exact shared Page library allowlist rejects scratch Page 'ui' bypass and POST /pages/pe.js while allowing same-origin GETs of /pages/pe.js and /pages/ui/pe-ui.js", async () => {
    const dispatched: Array<{ key: string; requestId: string; body: unknown }> = [];
    const host = await bootHost({
      exchange: defaultScriptExchange(dispatched),
      setupHomes: ({ userHome }) => {
        const uiPageDir = join(userHome, "Pages", "ui");
        mkdirSync(uiPageDir, { recursive: true });
        writeFileSync(join(uiPageDir, "index.html"), "<!doctype html><p>scratch page ui</p>");
      },
    });
    try {
      // 1. Scratch Page named `ui` MUST NOT bypass runtime-owner or cookie admission!
      const uiState = await rawHttp(`${host.baseUrl}/pages/ui/state`, {
        method: "GET",
        headers: { "sec-fetch-site": "same-origin" },
      });
      expect(uiState.status, uiState.text).toBe(403);

      const uiAct = await rawHttp(`${host.baseUrl}/pages/ui/act`, {
        method: "POST",
        headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" },
        body: JSON.stringify({ key: "op:host.status" }),
      });
      expect(uiAct.status, uiAct.text).toBe(403);

      // 2. POST /pages/pe.js MUST NOT get the static-read exemption!
      const postPeJs = await rawHttp(`${host.baseUrl}/pages/pe.js`, {
        method: "POST",
        headers: {
          "sec-fetch-site": "cross-site",
          cookie: "pe_browser=forged-invalid-cookie",
        },
        body: "{}",
      });
      expect(postPeJs.status, postPeJs.text).toBe(403);

      // 3. Same-origin GET of exact shared Page libraries (/pages/pe.js & /pages/ui/pe-ui.js)
      //    still succeeds with 200!
      const getPeJs = await rawHttp(`${host.baseUrl}/pages/pe.js`, {
        method: "GET",
        headers: { "sec-fetch-site": "same-origin" },
      });
      expect(getPeJs.status, getPeJs.text).toBe(200);
      expect(getPeJs.headers["content-type"]).toContain("javascript");

      const getPeUiJs = await rawHttp(`${host.baseUrl}/pages/ui/pe-ui.js`, {
        method: "GET",
        headers: { "sec-fetch-site": "same-origin" },
      });
      expect(getPeUiJs.status, getPeUiJs.text).toBe(200);
      expect(getPeUiJs.headers["content-type"]).toContain("javascript");
    } finally {
      await host.close();
    }
  });

  test("B1-04: Page act separates inherited read scope from mutation write fences (doc-bound pod.list inherits projectHome, documentless native session read uses sole session, direct doc query needs no fence while mutation requires exact fence)", async () => {
    const dispatched: Array<{ sessionId: string; key: string; body: unknown }> = [];
    const host = await bootHost({
      authenticateRequest: async (req) =>
        req.headers["x-test-auth"] === "client"
          ? { kind: "authenticated", role: "client", sessionKind: "paired" }
          : { kind: "absent" },
      projectHome: "Projects/Hospital",
      setupHomes: ({ isolatedRoot }) => {
        const projPodDir = join(
          isolatedRoot,
          "shared-drive",
          "Projects",
          "Hospital",
          "Pe.Tools",
          "Pods",
          "project-scoped-pod",
        );
        mkdirSync(join(projPodDir, "src"), { recursive: true });
        writeFileSync(
          join(projPodDir, "pod.json"),
          JSON.stringify({
            id: "project-scoped-pod",
            name: "Project Scoped Pod",
            version: "1.0.0",
            entrypoints: [{ sourcePath: "src/Inspect.cs", name: "Inspect" }],
          }),
        );
        writeFileSync(join(projPodDir, "src", "Inspect.cs"), 'WriteLine("proj");');
      },
      exchange: (sessionId, req) => {
        const parsed = req.body
          ? (JSON.parse(req.body) as {
              key?: string;
              operationKey?: string;
              request?: unknown;
              body?: unknown;
            })
          : {};
        const opKey = String(parsed.key ?? parsed.operationKey ?? "");
        dispatched.push({ sessionId, key: opKey, body: parsed.body ?? parsed.request });
        return defaultScriptExchange([])(sessionId, req);
      },
    });
    const cliCtx = mintContext({ kind: "human", via: "cli" });
    try {
      const slug = "b1-04-scope-page";
      const pubRes = await rawHttp(`${host.baseUrl}/pe/pages/publish`, {
        method: "POST",
        headers: { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(cliCtx) },
        body: JSON.stringify({
          kind: "page",
          slug,
          title: "B1-04 Scope Page",
          html: "<!doctype html><html><body><p>scope</p></body></html>",
        }),
      });
      expect(pubRes.status, pubRes.text).toBe(201);

      // 1. Document-bound Page `op:pod.list` WITHOUT expectedDocument inherits document/projectHome scope!
      const docPageHeaders = {
        "content-type": "application/json",
        "x-pe-page": slug,
        [HOST_CONTEXT_HEADER]: reveal(cliCtx),
      };
      const documentTarget = { kind: "document", key: DOC_KEY };
      const podListRes = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: docPageHeaders,
        body: JSON.stringify({ target: documentTarget, key: "op:pod.list", input: {} }),
      });
      expect(podListRes.status, podListRes.text).toBe(200);
      const podListOutcome = JSON.parse(podListRes.text) as CapabilityActOutcome;
      expect(podListOutcome.kind, podListRes.text).toBe("executed");
      if (podListOutcome.kind === "executed" && podListOutcome.result.kind === "immediate") {
        const pods = (podListOutcome.result.data as { pods?: Array<{ id: string }> }).pods ?? [];
        expect(
          pods.some((p) => p.id === "project-scoped-pod"),
          podListRes.text,
        ).toBe(true);
      }

      // 2. Direct `pe.do` document query (`op:revit.context.summary`) on document-bound Page
      //    succeeds 200 WITHOUT a write fence, while a mutation with missing OR stale fence refuses 409!
      const docQueryRes = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: docPageHeaders,
        body: JSON.stringify({
          target: documentTarget,
          key: "op:revit.context.summary",
          input: {},
        }),
      });
      expect(docQueryRes.status, docQueryRes.text).toBe(200);
      expect((JSON.parse(docQueryRes.text) as CapabilityActOutcome).kind).toBe("executed");

      const missingFenceMut = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: docPageHeaders,
        body: JSON.stringify({
          key: "op:scripting.execute",
          target: documentTarget,
          input: { scriptContent: 'WriteLine("no-fence");' },
        }),
      });
      expect(missingFenceMut.status, missingFenceMut.text).toBe(200);
      expect(missingFenceMut.text).toContain("stale-fence");

      const staleFenceMut = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: docPageHeaders,
        body: JSON.stringify({
          key: "op:scripting.execute",
          target: {
            kind: "document",
            key: DOC_KEY,
            fence: { incarnationId: "inc-b1", openId: "stale-open-999", keyEpoch: 99 },
          },
          input: {
            scriptContent: 'WriteLine("stale-fence");',
          },
        }),
      });
      expect(staleFenceMut.status, staleFenceMut.text).toBe(200);
      expect(staleFenceMut.text).toContain("stale-fence");
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(0);

      // 3. Documentless Page invoking native session read (`op:ducts.tables`) preserves sole-session
      //    selection (hits FakeRevitTransport on SESSION_ID, NOT `{ kind: "host" }`)!
      const sessionReadRes = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: docPageHeaders,
        body: JSON.stringify({ key: "op:ducts.tables", input: {} }),
      });
      expect(sessionReadRes.status, sessionReadRes.text).toBe(200);
      const sessionReadOutcome = JSON.parse(sessionReadRes.text) as CapabilityActOutcome;
      expect(sessionReadOutcome.kind, sessionReadRes.text).toBe("executed");
      expect(dispatched.some((d) => d.key === "ducts.tables" && d.sessionId === SESSION_ID)).toBe(
        true,
      );

      // 4. With 2 Revit sessions connected, a documentless Revit-strip Page with a session hint
      //    routes directly to that session (never failing session-ambiguous!), and a read-only
      //    Page can still run read queries while mutations refuse auth.read-only (P-107).
      const sessionB = "revit-b1-session-b";
      await host.setSessions([
        makeSessionRef(),
        { ...makeSessionRef(), sessionId: sessionB, sdkSessionId: "sdk-b1-session-b" },
      ]);
      const strip = (key: string) =>
        rawHttp(`${host.baseUrl}/pe/do`, {
          method: "POST",
          headers: {
            "x-pe-page": slug,
            "x-test-auth": "client",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            key,
            surface: "revit-strip",
            target: { kind: "session", session: sessionB },
            input: {},
          }),
        });
      const stripReadRes = await strip("op:ducts.tables");
      expect(stripReadRes.status, stripReadRes.text).toBe(200);
      expect((JSON.parse(stripReadRes.text) as CapabilityActOutcome).kind).toBe("executed");
      expect(dispatched.some((d) => d.key === "ducts.tables" && d.sessionId === sessionB)).toBe(
        true,
      );

      const stripMutRes = await strip("op:revit.apply.parameters-service-cache.refresh");
      expect(stripMutRes.status, stripMutRes.text).toBe(200);
      const stripMutOutcome = JSON.parse(stripMutRes.text) as CapabilityActOutcome;
      expect(stripMutOutcome.kind, stripMutRes.text).toBe("refused");
      if (stripMutOutcome.kind === "refused") expect(stripMutOutcome.code).toBe("auth.read-only");
    } finally {
      retireContext(cliCtx);
      await host.close();
    }
  });

  test("B1-05 (Falsifiers d & e): pending outbox tolerates deleted --file/omitted --stdin & refuses modified file; legacy non-UUID via x-pe-action-id & conflict 400; address-only reopen replay vs fresh stale-fence refusal", async () => {
    const dispatched: Array<{ key: string; requestId: string; body: unknown }> = [];
    let dropNextDoResponse = false;
    const host = await bootHost({
      exchange: (sessionId, req) => {
        const reply = defaultScriptExchange(dispatched)(sessionId, req);
        return reply;
      },
      onRequest: (req, res) => {
        // Intercept HTTP response write AFTER the host executes & commits the row in pe.db!
        if (dropNextDoResponse && req.method === "POST" && req.url?.startsWith("/pe/do")) {
          const origEnd = res.end.bind(res);
          res.end = ((..._args: unknown[]) => {
            req.socket.destroy();
            return res;
          }) as typeof res.end;
          void origEnd;
        }
        return false;
      },
    });
    const cliCtx = mintContext({ kind: "human", via: "cli" });
    const prevHostCtx = process.env[HOST_CONTEXT_VARIABLE];
    process.env[HOST_CONTEXT_VARIABLE] = reveal(cliCtx);
    const logs: string[] = [];
    const stdoutChunks: string[] = [];
    const origLog = console.log;
    const origStdoutWrite = process.stdout.write.bind(process.stdout);
    try {
      const outboxDir = join(stateTree(host.stateDir).state, host.serviceName, "do-outbox");
      const hasOutboxFor = (id: string) =>
        existsSync(outboxDir) &&
        readdirSync(outboxDir).some(
          (f) =>
            (JSON.parse(readFileSync(join(outboxDir, f), "utf8")) as { actionId?: string })
              .actionId === id,
        );

      // 1. Legacy non-UUID `pea script execute --file <tmp>` where host commits row in pe.db
      //    then drops the HTTP response (lost ack!). Outbox remains pending.
      const legacyScriptId = "legacy-script-act-1";
      const tmpScriptFile = join(host.isolatedRoot, "Ephemeral.cs");
      writeFileSync(tmpScriptFile, 'WriteLine("legacy-script-ok");');
      dropNextDoResponse = true;
      await expect(
        new PeaCliCommands({ hostBaseUrl: host.baseUrl, timeoutMs: 450 })
          .scriptCommand()
          .subCommands.execute.run({
            values: {
              host: host.baseUrl,
              actionId: legacyScriptId,
              documentKey: DOC_KEY,
              workspace: "default",
              file: tmpScriptFile,
              json: false,
              stdin: false,
            },
            explicit: { workspace: true },
            positionals: [],
            commandPath: ["script", "execute"],
          } as never),
      ).rejects.toThrow();
      dropNextDoResponse = false;
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(1);
      expect(hasOutboxFor(legacyScriptId)).toBe(true);

      // While outbox is active: modifying <tmpScriptFile> MUST refuse BEFORE sending HTTP & keep outbox!
      const beforeModifiedHttp = dispatched.length;
      writeFileSync(tmpScriptFile, 'WriteLine("TAMPERED");');
      await expect(
        new PeaCliCommands({ hostBaseUrl: host.baseUrl }).scriptCommand().subCommands.execute.run({
          values: {
            host: host.baseUrl,
            actionId: legacyScriptId,
            documentKey: DOC_KEY,
            workspace: "default",
            file: tmpScriptFile,
            json: false,
            stdin: false,
          },
          explicit: { workspace: true },
          positionals: [],
          commandPath: ["script", "execute"],
        } as never),
      ).rejects.toThrow(/unacknowledged immutable request/i);
      expect(dispatched.length).toBe(beforeModifiedHttp);
      expect(hasOutboxFor(legacyScriptId)).toBe(true);

      // Delete <tmpScriptFile> AND reopen document under new fence F2!
      // Retry with missing --file (and no --stdin) MUST recover settled receipt via active outbox
      // with 0 extra dispatches AND clean up outbox on terminal settlement!
      rmSync(tmpScriptFile);
      const oldFence = host.currentFence();
      await host.reopenDocument("open-b1-05-reopened", 2);
      stdoutChunks.length = 0;
      process.stdout.write = ((chunk: string | Uint8Array) => {
        stdoutChunks.push(String(chunk));
        return true;
      }) as typeof process.stdout.write;
      await new PeaCliCommands({ hostBaseUrl: host.baseUrl })
        .scriptCommand()
        .subCommands.execute.run({
          values: {
            host: host.baseUrl,
            actionId: legacyScriptId,
            documentKey: DOC_KEY,
            workspace: "default",
            file: tmpScriptFile,
            json: true,
            stdin: false,
          },
          explicit: { workspace: true },
          positionals: [],
          commandPath: ["script", "execute"],
        } as never);
      process.stdout.write = origStdoutWrite;
      const recoveredScript = JSON.parse(stdoutChunks.join("").trim()) as {
        status?: string;
        output?: string;
      };
      expect(recoveredScript.status, stdoutChunks.join("")).toBe("Succeeded");
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(1);
      expect(hasOutboxFor(legacyScriptId)).toBe(false);

      // 2. Legacy non-UUID `pea host call` via x-pe-action-id + conflicting body.id/header 400!
      const legacyCallId = "legacy-call-act-1";
      console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
      await new PeaCliCommands({ hostBaseUrl: host.baseUrl }).hostCommand().subCommands.call.run({
        values: {
          host: host.baseUrl,
          key: "scripting.execute",
          actionId: legacyCallId,
          documentKey: DOC_KEY,
          request: JSON.stringify({
            scriptContent: 'WriteLine("legacy-call-ok");',
          }),
        },
        explicit: {},
        positionals: [],
        commandPath: ["host", "call"],
      } as never);
      console.log = origLog;
      const callRun1 = JSON.parse(logs.at(-1) ?? "{}") as CapabilityActOutcome;
      expect(callRun1.kind, logs.at(-1)).toBe("executed");
      if (callRun1.kind === "executed" && callRun1.result.kind === "receipt") {
        expect(callRun1.result.receipt.id).toBe(legacyCallId);
      }
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(2);

      // Conflicting body.id + x-pe-action-id MUST refuse HTTP 400!
      const conflictHeader = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: reveal(cliCtx),
          "x-pe-action-id": "different-legacy-id",
        },
        body: JSON.stringify({
          id: randomUUID(),
          key: "op:host.status",
          input: {},
        }),
      });
      expect(conflictHeader.status, conflictHeader.text).toBe(400);

      // 3. Fresh dispatch with stale pinned fence (oldFence) MUST refuse without dispatching!
      const staleFresh = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(cliCtx) },
        body: JSON.stringify({
          id: randomUUID(),
          key: "op:scripting.execute",
          target: { kind: "document", key: DOC_KEY, fence: oldFence },
          input: { scriptContent: 'WriteLine("stale");' },
        }),
      });
      expect(staleFresh.status, staleFresh.text).toBe(200);
      const staleFreshOutcome = JSON.parse(staleFresh.text) as CapabilityActOutcome;
      expect(staleFreshOutcome.kind, staleFresh.text).toBe("refused");
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(2);
    } finally {
      console.log = origLog;
      process.stdout.write = origStdoutWrite;
      process.exitCode = undefined;
      if (prevHostCtx === undefined) delete process.env[HOST_CONTEXT_VARIABLE];
      else process.env[HOST_CONTEXT_VARIABLE] = prevHostCtx;
      retireContext(cliCtx);
      await host.close();
    }
  });

  test("B1-01-r2: concurrent cliDo race on empty outbox slot dispatches only winner without overwrite, and ambiguous refusal (no x-pe-not-dispatched) retains outbox while explicit notDispatched clears it", async () => {
    const isolatedRoot = makeIsolatedTempDir(join(tmpdir(), "pe-b1-01-r2-"));
    const prevRuntimeRoot = process.env.PE_HOST_RUNTIME_ROOT;
    const prevHostCtx = process.env[HOST_CONTEXT_VARIABLE];
    const cliCtx = mintContext({ kind: "human", via: "cli" });
    process.env.PE_HOST_RUNTIME_ROOT = isolatedRoot;
    process.env[HOST_CONTEXT_VARIABLE] = reveal(cliCtx);
    const seenBodies: Array<Record<string, unknown>> = [];
    let mode: "drop" | "ambiguous-refusal" | "clean-refusal" = "drop";
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        seenBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        if (mode === "drop") {
          setTimeout(() => req.socket.destroy(), 50);
          return;
        }
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (mode === "clean-refusal") headers["x-pe-not-dispatched"] = "1";
        res.writeHead(200, headers);
        res.end(
          JSON.stringify({
            kind: "refused",
            refused: true,
            code: mode === "clean-refusal" ? "target.missing" : "capability.failed",
            reason: mode === "clean-refusal" ? "missing target" : "ambiguous failure",
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
    const findOutbox = (id: string) => {
      const stateRoot = stateTree(isolatedRoot).state;
      if (!existsSync(stateRoot)) return undefined;
      for (const svc of readdirSync(stateRoot)) {
        const dir = join(stateRoot, svc, "do-outbox");
        if (!existsSync(dir)) continue;
        for (const f of readdirSync(dir)) {
          const rec = JSON.parse(readFileSync(join(dir, f), "utf8")) as Record<string, unknown>;
          if (rec.actionId === id) return rec;
        }
      }
      return undefined;
    };
    try {
      // 1. Concurrent race on an empty slot with same actionId + different inputs:
      //    only winner reaches transport; loser throws conflict without overwriting file!
      const raceId = randomUUID();
      const [first, second] = await Promise.allSettled([
        cliDo({
          hostBaseUrl: baseUrl,
          actionId: raceId,
          timeoutMs: 120,
          resolve: async () => ({
            key: "op:scripting.execute",
            input: { scriptContent: 'WriteLine("winner-A");' },
          }),
        }),
        cliDo({
          hostBaseUrl: baseUrl,
          actionId: raceId,
          timeoutMs: 120,
          resolve: async () => ({
            key: "op:scripting.execute",
            input: { scriptContent: 'WriteLine("loser-B");' },
          }),
        }),
      ]);
      expect(first.status).toBe("rejected");
      expect(second.status).toBe("rejected");
      if (second.status === "rejected")
        expect(String(second.reason)).toContain("unacknowledged immutable request");
      // Only the winner reached transport (no loser-B body ever left the client!).
      expect(seenBodies.length).toBeGreaterThanOrEqual(1);
      expect(
        seenBodies.every(
          (b) =>
            (b.input as { scriptContent?: string })?.scriptContent === 'WriteLine("winner-A");',
        ),
      ).toBe(true);
      const savedWinner = findOutbox(raceId);
      expect(savedWinner).toBeTruthy();
      expect(
        ((savedWinner?.request as { input?: { scriptContent?: string } })?.input ?? {})
          .scriptContent,
      ).toBe('WriteLine("winner-A");');
      const winnerFirstSentAt = savedWinner?.firstSentAt;
      expect(typeof winnerFirstSentAt).toBe("string");

      // 2. Ambiguous refusal WITHOUT x-pe-not-dispatched keeps outbox intact!
      mode = "ambiguous-refusal";
      const ambigId = randomUUID();
      const ambigOut = await cliDo({
        hostBaseUrl: baseUrl,
        actionId: ambigId,
        timeoutMs: 5_000,
        resolve: async () => ({ key: "op:scripting.execute", input: { scriptContent: "ambig" } }),
      });
      expect(ambigOut.kind).toBe("refused");
      expect(findOutbox(ambigId)).toBeTruthy();

      // 3. Explicit first-send refusal WITH x-pe-not-dispatched clears outbox!
      mode = "clean-refusal";
      const cleanId = randomUUID();
      const cleanOut = await cliDo({
        hostBaseUrl: baseUrl,
        actionId: cleanId,
        timeoutMs: 5_000,
        resolve: async () => ({ key: "op:scripting.execute", input: { scriptContent: "clean" } }),
      });
      expect(cleanOut.kind).toBe("refused");
      expect(findOutbox(cleanId)).toBeUndefined();
    } finally {
      server.close();
      if (prevRuntimeRoot === undefined) delete process.env.PE_HOST_RUNTIME_ROOT;
      else process.env.PE_HOST_RUNTIME_ROOT = prevRuntimeRoot;
      if (prevHostCtx === undefined) delete process.env[HOST_CONTEXT_VARIABLE];
      else process.env[HOST_CONTEXT_VARIABLE] = prevHostCtx;
      retireContext(cliCtx);
      rmSync(isolatedRoot, { recursive: true, force: true });
    }
  });

  test("B1-07: standalone out-of-process HTTP pe_do persists do-outbox and sends ADMISSION_RESEND_HEADER after lost ack + journal discard", async () => {
    const dispatched: Array<{ key: string; requestId: string; body: unknown }> = [];
    let dropDo = true;
    const seenResends: string[] = [];
    const host = await bootHost({
      exchange: defaultScriptExchange(dispatched),
      onRequest: (req) => {
        if (req.method === "POST" && req.url?.startsWith("/pe/do")) {
          const r = req.headers[ADMISSION_RESEND_HEADER];
          if (typeof r === "string") seenResends.push(r);
          if (dropDo) {
            req.socket.destroy();
            return true;
          }
        }
        return false;
      },
    });
    const cliCtx = mintContext({ kind: "human", via: "cli" });
    const prevHostCtx = process.env[HOST_CONTEXT_VARIABLE];
    process.env[HOST_CONTEXT_VARIABLE] = reveal(cliCtx);
    try {
      const actionId = randomUUID();
      const standaloneCtx = {
        host: processToolHost(host.baseUrl),
        agent: { toolCallId: actionId },
        mcp: { extra: { requestId: actionId } },
      };
      // 1. First standalone HTTP pe_do loses TCP ack -> persists outbox!
      const firstRes = (await peDo.execute(
        {
          actionId,
          key: "op:scripting.execute",
          documentKey: DOC_KEY,
          input: {
            scriptContent: 'WriteLine("b1-07-standalone");',
          },
          timeoutSeconds: 5,
        } as never,
        standaloneCtx as never,
      )) as { isError?: boolean; content?: string };
      expect(firstRes.isError).toBe(true);
      const outboxDir = join(stateTree(host.stateDir).state, host.serviceName, "do-outbox");
      const saved = readdirSync(outboxDir)
        .map((f) => JSON.parse(readFileSync(join(outboxDir, f), "utf8")) as Record<string, unknown>)
        .find((r) => r.actionId === actionId);
      expect(saved).toBeTruthy();

      // 2. Discard journal, restore transport, retry standalone HTTP pe_do with same actionId:
      await new Promise((r) => setTimeout(r, 20));
      const db = new DatabaseSync(host.dbPath);
      try {
        db.prepare("DELETE FROM command").run();
        db.prepare(
          "INSERT OR REPLACE INTO kv (ns, key, value) VALUES ('meta', 'discarded_at', ?)",
        ).run(new Date().toISOString());
      } finally {
        db.close();
      }
      dropDo = false;
      seenResends.length = 0;

      const retryRes = (await peDo.execute(
        {
          actionId,
          key: "op:scripting.execute",
          documentKey: DOC_KEY,
          input: {
            scriptContent: 'WriteLine("b1-07-standalone");',
          },
          timeoutSeconds: 5,
        } as never,
        standaloneCtx as never,
      )) as { isError?: boolean; refusal?: { code?: string } };
      expect(retryRes.isError).toBe(true);
      expect(retryRes.refusal?.code).toBe("journal.discarded");
      expect(seenResends).toEqual([saved?.firstSentAt]);
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(0);
    } finally {
      if (prevHostCtx === undefined) delete process.env[HOST_CONTEXT_VARIABLE];
      else process.env[HOST_CONTEXT_VARIABLE] = prevHostCtx;
      retireContext(cliCtx);
      await host.close();
    }
  });

  test("B1-08: legacy pre-B1 rows recover when binding added session or omitted target, and named-script legacy rows reject changed/omitted input or mismatched mode", async () => {
    const dispatched: Array<{ key: string; requestId: string; body: unknown }> = [];
    const host = await bootHost({ exchange: defaultScriptExchange(dispatched) });
    const cliCtx = mintContext({ kind: "human", via: "cli" });
    const insertLegacy = (
      id: string,
      key: string,
      target: Record<string, unknown>,
      input: Record<string, unknown>,
      intentSha: string,
      result: unknown,
    ) => {
      const now = new Date().toISOString();
      const receipt = {
        id,
        key,
        caller: { kind: "human", via: "cli" },
        target,
        input,
        startedAt: now,
        basis: null,
        effects: [],
        state: "succeeded",
        settledAt: now,
        result,
        steps: [],
      };
      const nowMs = Date.now();
      const db = new DatabaseSync(host.dbPath);
      try {
        db.prepare(
          "INSERT INTO command (id, receipt_id, revision, key, intent_sha, run_ref, state, dispatched_ms, receipt_json, first_seq, created_ms, updated_ms) VALUES (?, ?, 1, ?, ?, NULL, 'succeeded', ?, ?, 1, ?, ?)",
        ).run(id, `rcpt-${id}`, key, intentSha, nowMs, JSON.stringify(receipt), nowMs, nowMs);
      } finally {
        db.close();
      }
    };
    const postDo = (body: Record<string, unknown>) =>
      rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(cliCtx) },
        body: JSON.stringify(body),
      }).then((r) => JSON.parse(r.text) as CapabilityActOutcome);

    try {
      const fence = host.currentFence();
      // 1. Legacy row where binding added `session` to a document target (old intent_sha omitted session).
      const addedSessId = randomUUID();
      const addedSessInput = {
        scriptContent: 'WriteLine("legacy-added-sess");',
      };
      insertLegacy(
        addedSessId,
        "scripting.execute",
        { kind: "document", key: DOC_KEY, fence, session: SESSION_ID },
        addedSessInput,
        sha256Hex(
          canonicalRouteInput({
            key: "scripting.execute",
            target: { kind: "document", key: DOC_KEY, fence },
            input: addedSessInput,
          }),
        ),
        { status: "Succeeded", executionId: "leg-sess", revitVersion: "2026", output: "ok-sess" },
      );
      const sessReplay = await postDo({
        id: addedSessId,
        key: "op:scripting.execute",
        target: { kind: "document", key: DOC_KEY },
        input: addedSessInput,
      });
      expect(sessReplay.kind).toBe("executed");

      // 2. Legacy row where old execute() hashed omitted target (`{ key, input }` only).
      const omittedTargetId = randomUUID();
      const omittedInput = { workspaceKey: "default" };
      insertLegacy(
        omittedTargetId,
        "scripting.workspace.bootstrap",
        { kind: "host" },
        omittedInput,
        sha256Hex(
          canonicalRouteInput({ key: "scripting.workspace.bootstrap", input: omittedInput }),
        ),
        { workspaceKey: "default" },
      );
      const omittedReplay = await postDo({
        id: omittedTargetId,
        key: "op:scripting.workspace.bootstrap",
        input: omittedInput,
      });
      expect(omittedReplay.kind).toBe("executed");

      // 3. Legacy named-script row with sealed sourceBundle + input:{foo:1} (no mode):
      const namedFullId = randomUUID();
      const sealedBundle = {
        files: [
          {
            path: "pod.json",
            bytesBase64: Buffer.from(
              JSON.stringify({
                id: "leg-pod",
                name: "Leg",
                version: "1.0.0",
                entrypoints: [{ sourcePath: "src/Run.cs" }],
              }),
            ).toString("base64"),
          },
          {
            path: "src/Run.cs",
            bytesBase64: Buffer.from('WriteLine("legacy-named");').toString("base64"),
          },
        ],
      };
      const namedStoredInput = {
        sourcePath: "src/Run.cs",
        sourceBundle: sealedBundle,
        input: { foo: 1 },
      };
      insertLegacy(
        namedFullId,
        "scripting.execute",
        { kind: "document", key: DOC_KEY, fence, session: SESSION_ID },
        namedStoredInput,
        sha256Hex(
          canonicalRouteInput({
            key: "scripting.execute",
            target: { kind: "document", key: DOC_KEY, fence },
            input: namedStoredInput,
          }),
        ),
        { status: "Succeeded", executionId: "leg-named", revitVersion: "2026", output: "ok-named" },
      );
      // Matching input:{foo:1} recovers!
      const okNamed = await postDo({
        id: namedFullId,
        key: "script:@leg-pod/src/Run.cs",
        target: { kind: "document", key: DOC_KEY },
        input: { input: { foo: 1 } },
      });
      expect(okNamed.kind).toBe("executed");
      // Changed input:{foo:2} MUST refuse action.id-reused!
      const badInput = await postDo({
        id: namedFullId,
        key: "script:@leg-pod/src/Run.cs",
        target: { kind: "document", key: DOC_KEY },
        input: { input: { foo: 2 } },
      });
      expect(badInput.kind).toBe("refused");
      if (badInput.kind === "refused") expect(badInput.code).toBe("action.id-reused");
      // Omitted input MUST refuse action.id-reused!
      const missingInput = await postDo({
        id: namedFullId,
        key: "script:@leg-pod/src/Run.cs",
        target: { kind: "document", key: DOC_KEY },
        input: {},
      });
      expect(missingInput.kind).toBe("refused");
      if (missingInput.kind === "refused") expect(missingInput.code).toBe("action.id-reused");
      // Mismatched rollback:true against stored non-rollback run MUST refuse action.id-reused!
      const badRollbackAdded = await postDo({
        id: namedFullId,
        key: "script:@leg-pod/src/Run.cs",
        target: { kind: "document", key: DOC_KEY },
        input: { input: { foo: 1 }, rollback: true },
      });
      expect(badRollbackAdded.kind).toBe("refused");
      if (badRollbackAdded.kind === "refused")
        expect(badRollbackAdded.code).toBe("action.id-reused");
      // Mismatched omitted rollback against stored rollback:true MUST also refuse action.id-reused!
      const namedRollbackId = randomUUID();
      const rollbackStoredInput = {
        sourcePath: "src/Run.cs",
        sourceBundle: sealedBundle,
        rollback: true,
      };
      insertLegacy(
        namedRollbackId,
        "scripting.execute",
        { kind: "document", key: DOC_KEY, fence, session: SESSION_ID },
        rollbackStoredInput,
        sha256Hex(
          canonicalRouteInput({
            key: "scripting.execute",
            target: { kind: "document", key: DOC_KEY, fence },
            input: rollbackStoredInput,
          }),
        ),
        {
          status: "Succeeded",
          executionId: "leg-rollback",
          revitVersion: "2026",
          output: "ok-rollback",
        },
      );
      const badRollbackOmitted = await postDo({
        id: namedRollbackId,
        key: "script:@leg-pod/src/Run.cs",
        target: { kind: "document", key: DOC_KEY },
        input: {},
      });
      expect(badRollbackOmitted.kind).toBe("refused");
      if (badRollbackOmitted.kind === "refused")
        expect(badRollbackOmitted.code).toBe("action.id-reused");
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(0);
    } finally {
      retireContext(cliCtx);
      await host.close();
    }
  });

  test("B1-09: invalid typed reply throws on attempt 1 without retry loop while retaining outbox, and reading a running action writes zero ownerless outbox files", async () => {
    // Part A: Malformed typed reply throws immediately after 1 HTTP request & retains outbox.
    const isolatedRoot = makeIsolatedTempDir(join(tmpdir(), "pe-b1-09-"));
    const prevRuntimeRoot = process.env.PE_HOST_RUNTIME_ROOT;
    const prevHostCtx = process.env[HOST_CONTEXT_VARIABLE];
    const cliCtx = mintContext({ kind: "human", via: "cli" });
    process.env.PE_HOST_RUNTIME_ROOT = isolatedRoot;
    process.env[HOST_CONTEXT_VARIABLE] = reveal(cliCtx);
    let hits = 0;
    const badServer = createServer((_req, res) => {
      hits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ kind: "bogus-unrecognized-outcome" }));
    });
    await new Promise<void>((resolve) => badServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = badServer.address();
    const badUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
    try {
      const badId = randomUUID();
      const started = Date.now();
      await expect(
        cliDo({
          hostBaseUrl: badUrl,
          actionId: badId,
          timeoutMs: 4_000,
          resolve: async () => ({ key: "op:scripting.execute", input: { scriptContent: "x" } }),
        }),
      ).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(1_500);
      expect(hits).toBe(1);
      // Outbox retained on disk!
      const stateRoot = stateTree(isolatedRoot).state;
      const outboxFiles = readdirSync(stateRoot).flatMap((svc) => {
        const d = join(stateRoot, svc, "do-outbox");
        return existsSync(d) ? readdirSync(d) : [];
      });
      expect(outboxFiles.length).toBe(1);
    } finally {
      badServer.close();
      if (prevRuntimeRoot === undefined) delete process.env.PE_HOST_RUNTIME_ROOT;
      else process.env.PE_HOST_RUNTIME_ROOT = prevRuntimeRoot;
      rmSync(isolatedRoot, { recursive: true, force: true });
    }

    // Part B: Reading a running action via CLI `pea host call --key op:action.read` and standalone
    // HTTP `pe_do` writes ZERO ownerless files to `do-outbox`!
    let releaseRunning!: () => void;
    const runningGate = new Promise<void>((r) => {
      releaseRunning = r;
    });
    let startedRunning!: () => void;
    const runningStarted = new Promise<void>((r) => {
      startedRunning = r;
    });
    const host = await bootHost({
      exchange: (_sessionId, request) => {
        const body = request.body ? JSON.parse(request.body) : {};
        const opKey = String(body.key ?? body.operationKey ?? "");
        const requestId = String(body.requestId ?? randomUUID());
        if (opKey === "host.ops.catalog") {
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: {
              hostContractVersion: HOST_CONTRACT_VERSION,
              keys: ["host.ops.catalog", "scripting.execute"],
            },
          });
        }
        if (opKey === "scripting.execute") {
          return Effect.promise(async () => {
            startedRunning();
            await runningGate;
            return jsonReply({
              requestId,
              key: opKey,
              verdict: "ok",
              touched: { kind: "wrote", created: [], modified: [42], deleted: [] },
              result: {
                status: "Succeeded",
                executionId: "b1-09-done",
                revitVersion: "2026",
                targetFramework: "net8.0-windows",
                output: "done",
                diagnostics: [],
              },
            });
          });
        }
        return jsonReply({ requestId, key: opKey, verdict: "ok", result: {} });
      },
    });
    const origLog = console.log;
    const logs: string[] = [];
    try {
      const runningId = randomUUID();
      const inFlight = rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(cliCtx) },
        body: JSON.stringify({
          id: runningId,
          key: "op:scripting.execute",
          target: { kind: "document", key: DOC_KEY },
          input: { scriptContent: 'WriteLine("slow");' },
        }),
      });
      await runningStarted;

      const outboxDir = join(stateTree(host.stateDir).state, host.serviceName, "do-outbox");
      const countOutbox = () => (existsSync(outboxDir) ? readdirSync(outboxDir).length : 0);
      expect(countOutbox()).toBe(0);

      console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
      await new PeaCliCommands({ hostBaseUrl: host.baseUrl }).hostCommand().subCommands.call.run({
        values: {
          host: host.baseUrl,
          key: "op:action.read",
          request: JSON.stringify({ id: runningId }),
        },
        explicit: {},
        positionals: [],
        commandPath: ["host", "call"],
      } as never);
      console.log = origLog;
      const cliRead = JSON.parse(logs.at(-1) ?? "{}") as CapabilityActOutcome;
      expect(cliRead.kind).toBe("executed");
      if (cliRead.kind === "executed" && cliRead.result.kind === "receipt")
        expect(cliRead.result.receipt.state).toBe("running");
      expect(countOutbox()).toBe(0);

      const mcpRead = (await peDo.execute(
        { key: "op:action.read", input: { id: runningId }, timeoutSeconds: 5 } as never,
        {
          host: processToolHost(host.baseUrl),
          agent: { toolCallId: randomUUID() },
          mcp: { extra: { requestId: randomUUID() } },
        } as never,
      )) as { ok?: boolean; result?: { state?: string } };
      expect(mcpRead.ok).toBe(true);
      expect(mcpRead.result?.state).toBe("running");
      expect(countOutbox()).toBe(0);

      releaseRunning();
      await inFlight;
    } finally {
      releaseRunning();
      console.log = origLog;
      if (prevHostCtx === undefined) delete process.env[HOST_CONTEXT_VARIABLE];
      else process.env[HOST_CONTEXT_VARIABLE] = prevHostCtx;
      retireContext(cliCtx);
      await host.close();
    }
  });

  test("W1-SCRIPT-INTENT: real gunshi CLI parser and MCP refuse unsupported preview/mode flags and inputs with 0 dispatches while normal and rollback previews succeed", async () => {
    const dispatched: Array<{ key: string; requestId: string; body: unknown }> = [];
    const peaBearer = "pea-w1-script-intent";
    const mcpSessions = new Map([
      [
        peaBearer,
        {
          thread: "thr-w1-intent",
          turn: "turn-w1-intent",
          stopRequested: false,
          ancestors: [],
          initiatingRole: "owner" as const,
        },
      ],
    ]);
    const host = await bootHost({
      mcpSessions,
      setupHomes: ({ userHome }) => {
        const podDir = join(userHome, "Pods", "intent-pod");
        mkdirSync(join(podDir, "src"), { recursive: true });
        writeFileSync(
          join(podDir, "pod.json"),
          JSON.stringify({
            id: "intent-pod",
            title: "Intent Pod",
            entrypoints: [{ sourcePath: "src/Run.cs", name: "Run" }],
          }),
        );
        writeFileSync(join(podDir, "src", "Run.cs"), 'WriteLine("intent-pod-ok");\n');
      },
      exchange: defaultScriptExchange(dispatched),
    });
    const cliCtx = mintContext({ kind: "human", via: "cli" });
    const prevHostCtx = process.env[HOST_CONTEXT_VARIABLE];
    const prevRuntimeRoot = process.env.PE_HOST_RUNTIME_ROOT;
    const isolatedOutbox = makeIsolatedTempDir(join(tmpdir(), "pe-w1-intent-outbox-"));
    process.env[HOST_CONTEXT_VARIABLE] = reveal(cliCtx);
    process.env.PE_HOST_RUNTIME_ROOT = isolatedOutbox;
    const outboxDir = join(stateTree(isolatedOutbox).state, host.serviceName, "do-outbox");
    const countOutbox = () => (existsSync(outboxDir) ? readdirSync(outboxDir).length : 0);
    const tsRoot = resolve(import.meta.dirname, "../../..");
    const jitiCliPath = join(tsRoot, "node_modules", "jiti", "lib", "jiti-cli.mjs");
    const peaMainPath = join(tsRoot, "apps", "pea", "src", "main.ts");
    const execFileAsync = promisify(execFileCb);
    const runRealPeaCli = async (argv: string[]) => {
      try {
        const { stdout, stderr } = await execFileAsync(
          process.execPath,
          [jitiCliPath, peaMainPath, ...argv],
          { env: process.env, timeout: 20_000 },
        );
        return { code: 0, stdout, stderr };
      } catch (err) {
        const e = err as { code?: number; stdout?: string; stderr?: string };
        return {
          code: typeof e.code === "number" ? e.code : 1,
          stdout: e.stdout ?? "",
          stderr: e.stderr ?? "",
        };
      }
    };
    try {
      // 1. Real `pea` CLI (`ts/apps/pea/src/main.ts`) refuses unsupported preview/mode flags (space and = forms)
      //    and boolean =value with exact parser error messages and 0 dispatches!
      const callArgs = [
        "host",
        "call",
        "--host",
        host.baseUrl,
        "--key",
        "op:scripting.execute",
        "--document-key",
        DOC_KEY,
        "--request",
        JSON.stringify({ scriptContent: 'WriteLine("cli-call-ok");' }),
      ];
      const badCases: Array<[string[], RegExp]> = [
        [[...callArgs, "--json=false"], /Boolean option '--json' does not accept an inline value/],
        [[...callArgs, "--json", "--typo"], /Unknown option '--typo' for 'host call'/],
        [[...callArgs, "--mode", "safe", "--json"], /Unknown option '--mode' for 'host call'/],
        [
          [
            "host",
            "call",
            `--host=${host.baseUrl}`,
            "--key=op:scripting.execute",
            `--document-key=${DOC_KEY}`,
            `--request=${JSON.stringify({ scriptContent: 'WriteLine("no");' })}`,
            "--mode=safe",
          ],
          /Unknown option '--mode' for 'host call'/,
        ],
        [
          [
            "host",
            "call",
            "--host",
            host.baseUrl,
            "--key",
            "script:@intent-pod/src/Run.cs",
            "--document-key",
            DOC_KEY,
            "--request",
            JSON.stringify({ mode: "safe" }),
          ],
          /unrecognized_keys[\s\S]*"mode"/,
        ],
        [
          [
            "script",
            "execute",
            "--host",
            host.baseUrl,
            "--document-key",
            DOC_KEY,
            "--script-content",
            'WriteLine("no");',
            "--json",
            "--permission-mode",
            "ReadOnly",
          ],
          /Unknown option '--permission-mode' for 'script execute'/,
        ],
        [
          [
            "script",
            "execute",
            `--host=${host.baseUrl}`,
            `--document-key=${DOC_KEY}`,
            '--script-content=WriteLine("no");',
            "--permission-mode=ReadOnly",
          ],
          /Unknown option '--permission-mode' for 'script execute'/,
        ],
        [
          [
            "script",
            "execute",
            "--host",
            host.baseUrl,
            "--document-key",
            DOC_KEY,
            "--script-content",
            'WriteLine("no");',
            "--rollback=false",
          ],
          /Boolean option '--rollback' does not accept an inline value \('=false'\)/,
        ],
      ];
      for (const [argv, pattern] of badCases) {
        const res = await runRealPeaCli(argv);
        expect(res.code, `expected non-zero for ${argv.join(" ")}: ${res.stderr}`).not.toBe(0);
        expect(res.stderr, `stderr for ${argv.join(" ")}`).toMatch(pattern);
      }
      // `--` terminator stops option checking so trailing tokens do not trigger Unknown option.
      const termRes = await runRealPeaCli(["host", "call", "--", "--mode", "safe"]);
      expect(termRes.code).not.toBe(0);
      expect(termRes.stderr).toMatch(/Provide --key <operation\.key>\./);
      expect(termRes.stderr).not.toMatch(/Unknown option/);
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(0);
      expect(countOutbox()).toBe(0);

      // 2. Legitimate CLI parsing: --help works, --rollback --json dispatches rollback:true, and host call succeeds!
      expect((await runRealPeaCli(["host", "call", "--help"])).code).toBe(0);
      expect((await runRealPeaCli(["script", "execute", "--help"])).code).toBe(0);
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(0);

      const previewCli = await runRealPeaCli([
        "script",
        "execute",
        "--host",
        host.baseUrl,
        "--document-key",
        DOC_KEY,
        "--script-content",
        'WriteLine("cli-preview");',
        "--rollback",
        "--json",
      ]);
      expect(previewCli.code, previewCli.stderr).toBe(0);
      expect(JSON.parse(previewCli.stdout.trim())).toMatchObject({ status: "Succeeded" });
      const scriptCallsAfterPreview = dispatched.filter((d) => d.key === "scripting.execute");
      expect(scriptCallsAfterPreview).toHaveLength(1);
      expect((scriptCallsAfterPreview[0]!.body as Record<string, unknown>).rollback).toBe(true);

      const callCli = await runRealPeaCli([...callArgs, "--json"]);
      expect(callCli.code, callCli.stderr).toBe(0);
      expect(JSON.parse(callCli.stdout)).toMatchObject({ kind: "executed" });
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(2);

      // 3. MCP pe_find hint + pe_read refusal (R3) + pe_do strict named-script input validation + rollback preview!
      await settle(host.runs.open({ thread: "thr-w1-intent", turn: "turn-w1-intent" }, [], false));
      const mcp = await openMcpSession(host.baseUrl, { authorization: `Bearer ${peaBearer}` });
      const findRes = await mcp.callTool("pe_find", {});
      expect(findRes.isError, findRes.text).toBe(false);
      const hint = String((findRes.parsed as { hint?: string }).hint ?? "");
      expect(hint).toContain("Transact");
      expect(hint).toContain("rollback: true");
      expect(hint).toContain("Synchronize stays separate from Apply");
      expect(hint).not.toContain("complete footprint");
      expect(hint).not.toContain("come back held");
      expect(peDo.description).toContain("Synchronize stays separate from Apply");
      expect(peDo.description).not.toContain("result that says held");

      const readScript = await mcp.callTool("pe_read", {
        key: "script:@intent-pod/src/Run.cs",
        documentKey: DOC_KEY,
      });
      expect(readScript.isError || readScript.parsed.ok === false).toBe(true);

      const badMcpInput = await mcp.callTool("pe_do", {
        key: "script:@intent-pod/src/Run.cs",
        documentKey: DOC_KEY,
        input: { mode: "safe" },
      });
      expect(badMcpInput.isError || badMcpInput.parsed.ok === false).toBe(true);
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(2);

      const okMcpPreview = await mcp.callTool("pe_do", {
        key: "script:@intent-pod/src/Run.cs",
        documentKey: DOC_KEY,
        input: { rollback: true },
      });
      expect(okMcpPreview.isError, okMcpPreview.text).toBe(false);
      const scriptCallsAfterMcp = dispatched.filter((d) => d.key === "scripting.execute");
      expect(scriptCallsAfterMcp).toHaveLength(3);
      expect((scriptCallsAfterMcp[2]!.body as Record<string, unknown>).rollback).toBe(true);

      // 4. Raw HTTP POST /pe/do: named script:@... rejects top-level input.mode/permissionMode/non-bool rollback
      //    BEFORE admission/dispatch, raw op:scripting.execute is already guarded by native.input, and nested
      //    script arguments (input.input.mode) + rollback + timeoutSeconds + replay by original id all work!
      const countDbCommands = () => {
        const db = new DatabaseSync(host.dbPath, { readOnly: true });
        try {
          return (db.prepare("SELECT COUNT(*) AS n FROM command").get() as { n: number }).n;
        } finally {
          db.close();
        }
      };
      const postRawDo = (body: Record<string, unknown>) =>
        rawHttp(`${host.baseUrl}/pe/do`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [HOST_CONTEXT_HEADER]: reveal(cliCtx),
          },
          body: JSON.stringify(body),
        });
      const dispatchesBeforeRaw = dispatched.filter((d) => d.key === "scripting.execute").length;
      const cmdsBeforeRaw = countDbCommands();
      for (const badInput of [
        { mode: "safe" },
        { permissionMode: "ReadOnly" },
        { rollback: "false" },
      ]) {
        const res = await postRawDo({
          id: randomUUID(),
          key: "script:@intent-pod/src/Run.cs",
          target: { kind: "document", key: DOC_KEY },
          input: badInput,
        });
        expect(res.status, `named script ${JSON.stringify(badInput)} -> ${res.text}`).toBe(400);
      }
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(
        dispatchesBeforeRaw,
      );
      expect(countDbCommands()).toBe(cmdsBeforeRaw);

      // Existing native schema guard on raw op:scripting.execute (no redundant control needed):
      for (const badOpInput of [
        { scriptContent: 'WriteLine("no");', permissionMode: "ReadOnly" },
        { scriptContent: 'WriteLine("no");', mode: "safe" },
      ]) {
        const res = await postRawDo({
          id: randomUUID(),
          key: "op:scripting.execute",
          target: { kind: "document", key: DOC_KEY },
          input: badOpInput,
        });
        expect(res.status, res.text).toBe(200);
        const outcome = JSON.parse(res.text) as CapabilityActOutcome;
        expect(outcome.kind, res.text).toBe("refused");
        if (outcome.kind === "refused") expect(outcome.code).toBe("native.input");
      }
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(
        dispatchesBeforeRaw,
      );

      // Ordinary nested script args (input.input.mode/permissionMode) + rollback + timeoutSeconds succeed,
      // and retry by original id recovers even after the Pod script file changes on disk!
      const nestedId = randomUUID();
      const nestedPayload = {
        id: nestedId,
        key: "script:@intent-pod/src/Run.cs",
        target: { kind: "document", key: DOC_KEY },
        input: {
          input: { mode: "safe", permissionMode: "ReadOnly" },
          rollback: true,
          timeoutSeconds: 30,
        },
      };
      const nestedRes = await postRawDo(nestedPayload);
      expect(nestedRes.status, nestedRes.text).toBe(200);
      expect((JSON.parse(nestedRes.text) as CapabilityActOutcome).kind).toBe("executed");
      const callsAfterNested = dispatched.filter((d) => d.key === "scripting.execute");
      expect(callsAfterNested).toHaveLength(dispatchesBeforeRaw + 1);
      expect(callsAfterNested.at(-1)!.body).toMatchObject({
        input: { mode: "safe", permissionMode: "ReadOnly" },
        rollback: true,
        timeoutSeconds: 30,
      });

      writeFileSync(
        join(host.userHome, "Pods", "intent-pod", "src", "Run.cs"),
        'WriteLine("changed-on-disk");\n',
      );
      const replayRes = await postRawDo(nestedPayload);
      expect(replayRes.status, replayRes.text).toBe(200);
      expect((JSON.parse(replayRes.text) as CapabilityActOutcome).kind).toBe("executed");
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(
        dispatchesBeforeRaw + 1,
      );

      const reusedDiffRes = await postRawDo({
        ...nestedPayload,
        input: {
          input: { mode: "different" },
          rollback: true,
          timeoutSeconds: 30,
        },
      });
      expect(reusedDiffRes.status, reusedDiffRes.text).toBe(200);
      const reusedOutcome = JSON.parse(reusedDiffRes.text) as CapabilityActOutcome;
      expect(reusedOutcome.kind).toBe("refused");
      if (reusedOutcome.kind === "refused") expect(reusedOutcome.code).toBe("action.id-reused");
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(
        dispatchesBeforeRaw + 1,
      );
    } finally {
      if (prevHostCtx === undefined) delete process.env[HOST_CONTEXT_VARIABLE];
      else process.env[HOST_CONTEXT_VARIABLE] = prevHostCtx;
      if (prevRuntimeRoot === undefined) delete process.env.PE_HOST_RUNTIME_ROOT;
      else process.env.PE_HOST_RUNTIME_ROOT = prevRuntimeRoot;
      retireContext(cliCtx);
      rmSync(isolatedOutbox, { recursive: true, force: true });
      await host.close();
    }
  }, 60_000);
});
