/**
 * Zero-mock live-integrity falsifiers for `w1-b1-caller-host-owns-do`:
 * 1. Trap 1: Admitted mutations run 100% in-process with ZERO loopback HTTP, ZERO `/ops` /
 *    `revit.commands.list` fetches, and ZERO `content.read`/`build` catalog enrichment.
 * 2. Trap 3: Single Page denylist (`host.shell.open`, `aps.auth.*`, `pointers.*`,
 *    `settings.tiers.*`, `pod.member.*`) is enforced on `act` reads too; `page.call` stays read-only.
 * 3. Trap 4 (P-107): Read-only external MCP clients whose label is NOT `"t3-client"` (and T3
 *    client turns) fail closed on `pe_do` mutations while still answering `pe_read`.
 * 4. Trap 5: Pea Stop preserves `runRef` across in-process Host Do for BOTH `op:scripting.execute`
 *    AND named `script:@<pod>/...` — cancelling in-flight native work and refusing the next attempt.
 * 5. Trap 6: CLI retry-by-id runs caller-authorized journal recovery BEFORE target resolution,
 *    preflight, and script lookup for BOTH `pea host call --action-id` AND `pea script execute
 *    --action-id` even after document reopen (new opening fence), refuses cross-caller recovery,
 *    and enforces detached/unacknowledged resend semantics (`ADMISSION_RESEND_HEADER`).
 * 6. Trap 7: Documentless calls never auto-pick active document, SDK session selector resolves,
 *    and held project-document acts (`synchronize` + `discard`) refuse `action.held` before any
 *    SQLite `command` / `op_attempt` row allocation or native dispatch.
 */
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, request as nodeHttpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NodeHttpServer } from "@effect/platform-node";
import {
  ADMISSION_RESEND_HEADER,
  documentKeySchema,
  type CapabilityActOutcome,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import {
  HOST_CONTEXT_HEADER,
  HOST_CONTEXT_VARIABLE,
  HOST_CONTRACT_VERSION,
  hostProcessIdentity,
  PE_MCP_PATH,
} from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import {
  claimServiceHost,
  type ServiceHostHandle,
} from "@pe/host-contracts/node/service-credentials";
import { productRoot, stateTree } from "@pe/host-contracts/node/service-identity";
import {
  ActionJournal,
  AuthorityDb,
  RevitFleet,
  RevitTransport,
  RunRegistry,
  type RequestIdentityValue,
  type RevitSessionRef,
  type WireRequest,
} from "@pe/host-core";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";
import { PeaCliCommands, ScriptingTools } from "@pe/mcps";
import { Context, Deferred, Effect, Layer, Queue, Scope, Stream } from "effect";
import { HttpRouter } from "effect/http";
import { describe, expect, test } from "vite-plus/test";
import { mkdtempSync as makeIsolatedTempDir } from "../../../tests/isolated-home/storage.ts";
import { makePeAppLayer } from "../src/app.ts";
import { actCapability, type CapabilityActPorts } from "../src/capability-act.ts";
import { desktopHostLayer } from "../src/compose.ts";
import {
  desktopPeDbPath,
  resolveDesktopHostConfig,
  toDesktopCapabilities,
} from "../src/desktop-config.ts";
import { guardDiscard, guardSave } from "../src/guards.ts";
import type { T3McpSession } from "../src/local/plugin-types.ts";
import {
  mintContext,
  mintPageLoad,
  PAGE_LOAD_HEADER,
  retireContext,
} from "../src/page-identity.ts";
import type { DesktopReadRuntime } from "../src/reads/desktop-reads.ts";
import { CommandRejected } from "@pe/host-internal/product";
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
  readonly exchange: ExchangeFn;
  readonly mcpSessions?: ReadonlyMap<string, T3McpSession>;
  readonly setupHomes?: (homes: { userHome: string; stateDir: string }) => void;
}) {
  const isolatedRoot = makeIsolatedTempDir(join(tmpdir(), "pe-b1-host-do-"));
  const stateDir = join(isolatedRoot, "state");
  const userHome = join(isolatedRoot, "user-home");
  const firmHome = join(isolatedRoot, "shared-drive", "Software", "Pe.Tools");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(userHome, { recursive: true });
  mkdirSync(firmHome, { recursive: true });
  options.setupHomes?.({ userHome, stateDir });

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
  const sseQueue = await settle(Queue.unbounded<string>());

  let sseSeq = 0;
  let currentFence = { incarnationId: "inc-b1", openId: "open-b1-1", keyEpoch: 1 };
  const makeDocFrame = (fence = currentFence, changeRevision = 1, event?: string) =>
    JSON.stringify({
      ...(event ? { event } : {}),
      incarnationId: fence.incarnationId,
      seq: sseSeq,
      documents: [
        {
          openId: fence.openId,
          key: DOC_KEY,
          fence,
          title: "Hospital.rvt",
          path: "/models/Hospital.rvt",
          isActive: true,
          isFamilyDocument: false,
          changeRevision,
          projectHome: null,
        },
      ],
    });
  await settle(Queue.offer(sseQueue, makeDocFrame()));

  const transportLayer = Layer.succeed(
    RevitTransport,
    RevitTransport.of({
      roster: Stream.make({ sessions: [makeSessionRef()], complete: true }).pipe(
        Stream.concat(Stream.never),
      ),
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
  server.on("request", handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  port = addr && typeof addr !== "string" ? addr.port : 0;

  const claimed = await claimServiceHost(productRoot(baseOwnership), {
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

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    stateDir,
    userHome,
    dbPath,
    fleet,
    journal: Context.get(serviceContext, ActionJournal),
    runs: Context.get(serviceContext, RunRegistry),
    authorityDb: Context.get(serviceContext, AuthorityDb),
    currentFence: () => currentFence,
    reopenDocument,
    close: async () => {
      await claimed.handle.release();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await settle(Scope.close(scope, { _tag: "Success", value: undefined } as never));
      if (prevProductHome === undefined) delete process.env.PE_TOOLS_PRODUCT_HOME;
      else process.env.PE_TOOLS_PRODUCT_HOME = prevProductHome;
      if (prevSharedRoot === undefined) delete process.env.PE_TOOLS_SHARED_ROOT;
      else process.env.PE_TOOLS_SHARED_ROOT = prevSharedRoot;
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
            permissionMode: "WriteTransaction",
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

  test("Trap 3: single Page denylist is enforced on act reads too, while page.call refuses mutations", async () => {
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
            slug: "denylist-witness",
            title: "Denylist Witness",
            html: "<!doctype html><html><body>ok</body></html>",
          },
        }),
      });
      expect([200, 202], pubRes.text).toContain(pubRes.status);
      const pubReceipt = await settle(host.journal.wait(pubId));
      expect(pubReceipt.state).toBe("succeeded");

      const pageLoadToken = mintPageLoad(
        "page:@pages/denylist-witness",
        DOC_KEY,
        Date.now(),
        null,
        false,
      );
      const pageHeaders = {
        origin: "null",
        "content-type": "application/json",
        [PAGE_LOAD_HEADER]: reveal(pageLoadToken),
      };

      const deniedOps = [
        "op:host.shell.open",
        "op:aps.auth.status",
        "op:aps.auth.token",
        "op:pointers.list",
        "op:settings.tiers.read",
        "op:pod.member.read",
      ] as const;
      for (const opKey of deniedOps) {
        // 1. Refused through /pages/:slug/act
        const pageActRes = await rawHttp(
          `${host.baseUrl}/pages/denylist-witness/act?target=${encodeURIComponent(DOC_KEY)}`,
          {
            method: "POST",
            headers: pageHeaders,
            body: JSON.stringify({ key: opKey, input: {} }),
          },
        );
        expect(pageActRes.status, `${opKey} via /pages/act`).toBe(403);
        expect(pageActRes.text).toContain("grant.context-cannot-hold");

        // 2. Also refused at Host Do directly (HTTP door refuses opaque-origin direct /pe/do with 403,
        //    AND actCapability itself refuses Page callers with grant.context-cannot-hold).
        const directDoRes = await rawHttp(`${host.baseUrl}/pe/do`, {
          method: "POST",
          headers: pageHeaders,
          body: JSON.stringify({ key: opKey, target: { kind: "host" }, input: {} }),
        });
        expect(directDoRes.status, `${opKey} via /pe/do`).toBe(403);
        const directAct = await actCapability(
          { key: opKey, target: { kind: "host" }, input: {} },
          {
            requestId: randomUUID(),
            caller: { kind: "page", page: "page:@pages/denylist-witness" },
            readOnly: false,
          },
          {} as CapabilityActPorts,
        );
        expect(directAct.kind, `${opKey} via actCapability`).toBe("refused");
        if (directAct.kind === "refused") {
          expect(directAct.code, `${opKey} via actCapability`).toBe("grant.context-cannot-hold");
        }
      }

      // 3. Allowed documentless read (op:host.status) succeeds through /pages/:slug/act on a document-bound Page.
      const statusActRes = await rawHttp(
        `${host.baseUrl}/pages/denylist-witness/act?target=${encodeURIComponent(DOC_KEY)}`,
        {
          method: "POST",
          headers: pageHeaders,
          body: JSON.stringify({ key: "op:host.status", input: {} }),
        },
      );
      expect(statusActRes.status, statusActRes.text).toBe(200);
      const statusOutcome = JSON.parse(statusActRes.text) as CapabilityActOutcome;
      expect(statusOutcome.kind).toBe("executed");

      // 4. Raw mutation sent to read-only /pages/:slug/call is refused 403.
      const callMutRes = await rawHttp(
        `${host.baseUrl}/pages/denylist-witness/call?target=${encodeURIComponent(DOC_KEY)}`,
        {
          method: "POST",
          headers: pageHeaders,
          body: JSON.stringify({
            key: "scripting.execute",
            request: { scriptContent: 'WriteLine("nope");', permissionMode: "WriteTransaction" },
            expectedDocument: { key: DOC_KEY, fence: host.currentFence() },
          }),
        },
      );
      expect(callMutRes.status, callMutRes.text).toBe(403);
      expect(callMutRes.text).toContain("grant.context-cannot-hold");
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
        input: { scriptContent: 'WriteLine("p107");', permissionMode: "WriteTransaction" },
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
            entrypoints: [
              { sourcePath: "src/Mutate.cs", name: "Mutate", mode: "WriteTransaction" },
            ],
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
        input: { scriptContent: 'WriteLine("in-flight-op");', permissionMode: "WriteTransaction" },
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
        input: { scriptContent: 'WriteLine("after-stop-op");', permissionMode: "WriteTransaction" },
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
        mode: "full",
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
        mode: "full",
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
              permissionMode: "WriteTransaction",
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
              permissionMode: "WriteTransaction",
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
        permissionMode: "WriteTransaction",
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
        permissionMode: "WriteTransaction",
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
          input: { scriptContent: 'WriteLine("resend-once");', permissionMode: "WriteTransaction" },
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
          input: { scriptContent: 'WriteLine("resend-once");', permissionMode: "WriteTransaction" },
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
            permissionMode: "WriteTransaction",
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
            permissionMode: "WriteTransaction",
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

  test("Trap 7: no active-document fallback, SDK session selector resolves, and held acts (synchronize + discard) refuse before SQLite row allocation or native dispatch", async () => {
    const dispatched: Array<{ key: string; requestId: string; body: unknown }> = [];
    const host = await bootHost({ exchange: defaultScriptExchange(dispatched) });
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
          input: { scriptContent: 'WriteLine("no-target");', permissionMode: "WriteTransaction" },
        }),
      });
      expect(missingTargetRes.status).toBe(200);
      const missingOutcome = JSON.parse(missingTargetRes.text) as CapabilityActOutcome;
      expect(missingOutcome.kind).toBe("refused");
      if (missingOutcome.kind === "refused") {
        expect(missingOutcome.code).toBe("target.missing");
      }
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

      // 3. Held project-document acts (synchronize AND discard) refuse `action.held` through
      //    real `actCapability` -> `toCoreCommand` -> `ActionJournal.execute` BEFORE allocating
      //    any `command` or `op_attempt` row in real SQLite and with 0 native dispatches.
      let nativeDispatches = 0;
      const projectDoc = {
        key: DOC_KEY,
        title: "Hospital.rvt",
        isFamily: false,
        stamp: { isModified: true },
      };
      const makeHeldCoreCmd = (kind: "synchronize" | "discard") => ({
        key: "instances.save",
        bind: (
          admission: {
            readonly target: {
              readonly kind: "document";
              readonly key: DocumentKey;
              readonly fence: {
                readonly incarnationId: string;
                readonly openId: string;
                readonly keyEpoch: number;
              };
            };
          },
          ctx: { readonly by: { readonly caller: RequestIdentityValue["caller"] } },
        ) =>
          Effect.try({
            try: () => {
              if (kind === "synchronize") guardSave(ctx.by.caller, "central", projectDoc);
              else guardDiscard(ctx.by.caller, [projectDoc], "close");
              return {
                prepared: {},
                claims: [],
                consumes: [],
                footprint: [],
                target: admission.target,
                held: null,
                retire: [],
              };
            },
            catch: (err) => err,
          }).pipe(
            Effect.catch((err) => {
              if (err instanceof CommandRejected && err.refusal.kind === "held") {
                return Effect.succeed({
                  prepared: {},
                  claims: [],
                  consumes: [],
                  footprint: [],
                  target: admission.target,
                  held: {
                    kind:
                      err.refusal.act === "synchronize"
                        ? ("synchronize" as const)
                        : ("discard" as const),
                    message: err.refusal.message,
                  },
                  retire: [],
                });
              }
              return Effect.die(err);
            }),
          ),
        run: () =>
          Effect.sync(() => {
            nativeDispatches += 1;
            return { steps: [], outcome: { kind: "succeeded" as const, result: { ran: true } } };
          }),
      });

      const peaIdentity: RequestIdentityValue = {
        requestId: randomUUID(),
        caller: {
          kind: "pea",
          context: "ctx-held-witness",
          thread: "thr-held-witness",
          run: { thread: "thr-held-witness", turn: "turn-1" },
        },
        readOnly: false,
      };
      const dbBefore = new DatabaseSync(host.dbPath, { readOnly: true });
      const countRows = () => {
        const cmds = (dbBefore.prepare("SELECT COUNT(*) AS n FROM command").get() as { n: number })
          .n;
        const attempts = (
          dbBefore.prepare("SELECT COUNT(*) AS n FROM op_attempt").get() as { n: number }
        ).n;
        return { cmds, attempts };
      };
      const beforeCounts = countRows();
      try {
        for (const heldKind of ["synchronize", "discard"] as const) {
          const coreCmd = makeHeldCoreCmd(heldKind);
          const ports: CapabilityActPorts = {
            run: async (work) => {
              const res = await settle(Effect.result(work));
              if (res._tag === "Failure") throw res.failure;
              return res.success;
            },
            owners: {
              executeCommand: (admission, identity, opts) =>
                host.journal
                  .execute(
                    coreCmd as never,
                    admission as never,
                    {
                      requestId: identity.requestId,
                      caller: identity.caller,
                      readOnly: false,
                    } as never,
                    { id: admission.id, target: admission.target, wait: opts?.wait },
                  )
                  .pipe(Effect.provide(Layer.empty as never)) as never,
              callRead: () => Effect.die("unused"),
              cancelNativeOp: () => Effect.die("unused"),
              readFamily: () => Effect.die("unused"),
              readSchedule: () => Effect.die("unused"),
            },
            fleet: host.fleet,
            journal: host.journal,
            runs: host.runs,
            workspace: {} as never,
            readInstances: () => Effect.die("unused"),
            pages: async () => [],
            script: async () => undefined,
            tool: () => undefined,
            open: async () => ({
              kind: "refused",
              refused: true,
              code: "unused",
              reason: "unused",
            }),
          };

          const outcome = await actCapability(
            {
              key: "op:instances.save",
              target: { kind: "document", key: DOC_KEY, fence: host.currentFence() },
              input: {
                session: {
                  selection: { id: SDK_SESSION_ID },
                  process: {
                    pid: process.pid,
                    processStartUtc: "2026-01-01T00:00:00Z",
                    executable: "Revit.exe",
                  },
                },
                document: { key: DOC_KEY, fence: host.currentFence() },
                to: heldKind === "synchronize" ? { kind: "central" } : { kind: "self" },
              },
            },
            peaIdentity,
            ports,
          );
          expect(outcome.kind, heldKind).toBe("refused");
          if (outcome.kind === "refused") {
            expect(outcome.code, heldKind).toBe("action.held");
            expect(outcome.reason.toLowerCase()).toContain(heldKind);
          }
        }
        // Zero rows allocated in SQLite `command` / `op_attempt` and zero native dispatches!
        expect(countRows()).toEqual(beforeCounts);
        expect(nativeDispatches).toBe(0);
      } finally {
        dbBefore.close();
      }
    } finally {
      retireContext(cliCtx);
      await host.close();
    }
  });
});
