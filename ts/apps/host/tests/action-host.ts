import { PE_MCP_PATH, hostProcessIdentity } from "@pe/host-contracts/contracts";
import { productRoot, stateTree } from "@pe/host-contracts/node/service-identity";
import {
  claimServiceHost,
  type ServiceHostHandle,
} from "@positive-energy/sdk-client/pe-service-host";
import {
  SSE_EVENT_TYPES,
  type SseEventEnvelope,
  type TrackedDocumentSummary,
} from "@pe/host-contracts/pe-revit-contract";
import { NodeHttpServer } from "@effect/platform-node";
import { documentKeySchema, machineAttachments, type DocumentKey } from "@pe/host-contracts/agent";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import {
  createServer,
  request as nodeHttpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ActionJournal,
  CheckpointHistory,
  HomeRead,
  HomesService,
  RevitRead,
  AuthorityDb,
  RevitFleet,
  RevitTransport,
  RunRegistry,
  type RhvacRunner,
  type RevitSessionRef,
} from "@pe/host-core";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";
import { Context, Deferred, Effect, Exit, Layer, Queue, Scope, Stream } from "effect";
import { HttpRouter } from "effect/http";
import { mkdtempSync as makeIsolatedTempDir } from "../../../tests/isolated-home/storage.ts";
import type { PackageDiscoveryOptions } from "../src/pod-index.ts";
import { makePeAppLayer } from "../src/app.ts";
import { desktopHostLayer } from "../src/compose.ts";
import {
  desktopPeDbPath,
  resolveDesktopHostConfig,
  toDesktopCapabilities,
  type DesktopHostConfigValue,
} from "../src/desktop-config.ts";
import type { T3McpSession, T3PluginAuthResult } from "../src/local/plugin-types.ts";
import { MachineOwner } from "../src/machine.ts";
import type { DesktopReadRuntime } from "../src/reads/desktop-reads.ts";
import type { ReceiptExporter } from "../src/receipt-export.ts";
import { expect } from "vite-plus/test";
import {
  ERROR_CODES,
  type JsonValue,
  type OpEnvelope,
  type OpRequestEnvelope,
  type PeErrorCode,
} from "@pe/host-contracts/pe-revit-contract";
import {
  makeOpEnvelope,
  makeSseEvent,
  makeTrackedDoc,
} from "../../../packages/host-core/tests/in-memory-layer.ts";
import { settle } from "./effect-test.ts";

export interface TestWireRequest {
  readonly expectedFence?: OpRequestEnvelope["expectedFence"];
  readonly timeoutMs?: OpRequestEnvelope["timeoutMs"];
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly body?: string;
}

export interface TestWireReply {
  readonly status: number;
  readonly body: Uint8Array;
}

export type ExchangeFn = (
  sessionId: string,
  request: TestWireRequest,
) => Effect.Effect<TestWireReply> | TestWireReply;

const decoder = new TextDecoder();

function toOpEnvelope(reply: TestWireReply, requestId: string, opName: string): OpEnvelope {
  let obj: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(decoder.decode(reply.body));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw Error();
    obj = parsed as Record<string, unknown>;
  } catch {
    return makeOpEnvelope({
      requestId,
      opName,
      verdict: "abandoned",
      effectKnowledge: "unknown",
      error: {
        code: ERROR_CODES.CORRUPT_CLAIM,
        message: `Malformed reply (${reply.status})`,
        retryable: false,
      },
    });
  }
  if (typeof obj.productId === "string" && typeof obj.effectKnowledge === "string") {
    return obj as unknown as OpEnvelope;
  }
  const rid = typeof obj.requestId === "string" ? obj.requestId : requestId;
  const key = typeof obj.key === "string" ? obj.key : opName;
  const rawCode =
    obj.code ??
    (typeof obj.error === "object" && obj.error !== null
      ? (obj.error as Record<string, unknown>).code
      : undefined);
  const code: PeErrorCode =
    typeof rawCode === "string" && rawCode in ERROR_CODES
      ? (rawCode as PeErrorCode)
      : rawCode === "stale-fence" || rawCode === "document.stale"
        ? ERROR_CODES.DOC_FENCE_MISMATCH
        : rawCode === "op.unknown"
          ? ERROR_CODES.OP_NOT_FOUND
          : rawCode === "cancelled"
            ? ERROR_CODES.CANCELLED
            : ERROR_CODES.INVALID_REQUEST;
  const detail =
    typeof obj.detail === "string"
      ? obj.detail
      : typeof obj.error === "object" &&
          obj.error !== null &&
          typeof (obj.error as Record<string, unknown>).message === "string"
        ? ((obj.error as Record<string, unknown>).message as string)
        : undefined;
  const metadata: Record<string, JsonValue> = {};
  for (const field of [
    "touched",
    "evidence",
    "nativeEvidence",
    "opReceipt",
    "ranOn",
    "transport",
  ] as const) {
    if (obj[field] !== undefined) metadata[field] = obj[field] as JsonValue;
  }
  const metaOpt = Object.keys(metadata).length ? { metadata } : {};
  const v = reply.status === 404 || code === ERROR_CODES.OP_NOT_FOUND ? "not_found" : obj.verdict;
  if (v === "not_found")
    return makeOpEnvelope({
      requestId: rid,
      opName: key,
      verdict: "rejected",
      effectKnowledge: "unchanged",
      error: { code: ERROR_CODES.OP_NOT_FOUND, message: detail ?? "Unknown", retryable: false },
    });
  if (v === "ok" || v === "committed")
    return makeOpEnvelope({
      requestId: rid,
      opName: key,
      verdict: "committed",
      effectKnowledge: "confirmed",
      ...(obj.result !== undefined ? { result: obj.result as JsonValue } : {}),
      ...metaOpt,
    });
  if (v === "refused" || v === "rejected")
    return makeOpEnvelope({
      requestId: rid,
      opName: key,
      verdict: "rejected",
      effectKnowledge: "unchanged",
      error: { code, message: detail ?? "Refused", retryable: false },
      ...metaOpt,
    });
  if (v === "failed")
    return makeOpEnvelope({
      requestId: rid,
      opName: key,
      verdict: "failed",
      effectKnowledge:
        obj.effectKnowledge === "unknown" || obj.effectKnowledge === "confirmed"
          ? obj.effectKnowledge
          : "unchanged",
      error: { code, message: detail ?? "Failed", retryable: false },
      ...metaOpt,
    });
  if (v === "cancelled")
    return makeOpEnvelope({
      requestId: rid,
      opName: key,
      verdict: "cancelled",
      effectKnowledge: "unchanged",
      ...metaOpt,
    });
  if (v === "running" || v === "pending" || v === "started")
    return makeOpEnvelope({
      requestId: rid,
      opName: key,
      verdict: v === "started" ? "running" : v,
      effectKnowledge: "none",
      ...metaOpt,
    });
  return makeOpEnvelope({
    requestId: rid,
    opName: key,
    verdict: "abandoned",
    effectKnowledge: "unknown",
    error: {
      code: ERROR_CODES.CORRUPT_CLAIM,
      message: `Unrecognized verdict (${reply.status})`,
      retryable: false,
    },
  });
}

export function exchangeRevitTransport(options: {
  readonly roster: Stream.Stream<import("@pe/host-core").RevitRoster>;
  readonly events: (
    sessionId: string,
    sinceCursor?: number,
  ) => Stream.Stream<SseEventEnvelope, import("@pe/host-core").TransportLost>;
  readonly listDocs: (
    sessionId: string,
  ) => Effect.Effect<readonly TrackedDocumentSummary[], import("@pe/host-core").TransportLost>;
  readonly exchange: ExchangeFn;
}) {
  const opNames = new Map<string, string>();
  const run = (sid: string, req: TestWireRequest) => {
    const out = options.exchange(sid, req);
    return Effect.isEffect(out) ? out : Effect.succeed(out);
  };
  const toReq = (req: OpRequestEnvelope): TestWireRequest => {
    const meta =
      req.metadata && typeof req.metadata === "object" && !Array.isArray(req.metadata)
        ? (req.metadata as Record<string, unknown>)
        : {};
    const target = req.expectedFence
      ? {
          key: req.expectedFence.documentKeyId,
          fence: {
            incarnationId: req.expectedFence.openIncarnationId,
            openId: String(req.expectedFence.openSequence),
            keyEpoch: 0,
          },
          ...(typeof meta.changeRevision === "number"
            ? { changeRevision: meta.changeRevision }
            : {}),
          ...(typeof meta.source === "string" ? { source: meta.source } : {}),
        }
      : undefined;
    return {
      method: "POST",
      path: "/op/run",
      expectedFence: req.expectedFence,
      timeoutMs: req.timeoutMs,
      body: JSON.stringify({
        requestId: req.requestId,
        key: req.opName,
        body: req.input ?? {},
        ...(typeof meta.via === "string" ? { via: meta.via } : {}),
        ...(target ? { target } : {}),
      }),
    };
  };
  return RevitTransport.of({
    roster: options.roster,
    events: options.events,
    listDocs: options.listDocs,
    invokeOp: (sid, req) => {
      opNames.set(req.requestId, req.opName);
      return Effect.map(run(sid, toReq(req)), (r) => toOpEnvelope(r, req.requestId, req.opName));
    },
    getOp: (sid, rid) =>
      Effect.map(run(sid, { method: "GET", path: `/op/${encodeURIComponent(rid)}` }), (r) =>
        toOpEnvelope(r, rid, opNames.get(rid) ?? "op.unknown"),
      ),
    cancelOp: (sid, rid) =>
      Effect.map(
        run(sid, {
          method: "POST",
          path: `/op/${encodeURIComponent(rid)}/cancel`,
          body: JSON.stringify({ requestId: rid }),
        }),
        (r) => ({
          requestId: rid,
          productId: "Pe.Tools",
          cancelRequested: r.status === 200 || r.status === 202,
          alreadySettled: r.status === 409,
        }),
      ),
  });
}
export const DOC_KEY: DocumentKey = documentKeySchema.parse("doc-b1-caller-ownership");
export const SESSION_ID = "revit-b1-session";
export const SDK_SESSION_ID = "sdk-b1-session";
export const DOC_FENCE = { incarnationId: "inc-b1", openId: "1", keyEpoch: 0 };
const encoder = new TextEncoder();

export const jsonReply = (payload: unknown, status = 200): TestWireReply => ({
  status,
  body: encoder.encode(JSON.stringify(payload)),
});

export function rawHttp(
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

export const makeSessionRef = (): RevitSessionRef => ({
  sessionId: SESSION_ID,
  process: { id: process.pid, startUtcUnixMs: 1_700_000_000_000, instanceId: "inst-b1" },
  year: 2026,
  sdkSessionId: SDK_SESSION_ID,
  buildStamp: "b1-test",
  selector: { lane: "dev", serviceName: "b1-test", sourceRoot: null, installedRoot: null },
});

export async function bootHost(options: {
  readonly isolatedRoot?: string;
  readonly webRoot?: string;
  readonly authenticateRequest?: (req: IncomingMessage) => Promise<T3PluginAuthResult>;
  readonly exchange: ExchangeFn;
  readonly mcpSessions?: ReadonlyMap<string, T3McpSession>;
  readonly setupHomes?: (homes: {
    userHome: string;
    firmHome: string;
    stateDir: string;
    isolatedRoot: string;
  }) => void;
  readonly onRequest?: (req: IncomingMessage, res: ServerResponse, proceed: () => void) => boolean;
  readonly projectHome?: string | null;
  readonly documentPath?: string;
  readonly secondModel?: { readonly key: DocumentKey; readonly title: string };
  readonly rhvacRunner?: Layer.Layer<RhvacRunner>;
  readonly receipts?: (db: AuthorityDb["Service"]) => ReceiptExporter;
  readonly asksProjectHome?: true;
  readonly revitState?: (homes: {
    isolatedRoot: string;
    stateDir: string;
  }) => DesktopHostConfigValue["revitState"];
  readonly walkHome?: PackageDiscoveryOptions["walkHome"];
}) {
  const isolatedRoot =
    options.isolatedRoot ?? makeIsolatedTempDir(join(tmpdir(), "pe-b1-host-do-"));
  const stateDir = join(isolatedRoot, "state");
  const userHome = join(isolatedRoot, "user-home");
  const firmHome = join(isolatedRoot, "shared-drive", "Software", "Pe.Tools");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(userHome, { recursive: true });
  mkdirSync(firmHome, { recursive: true });
  options.setupHomes?.({ userHome, firmHome, stateDir, isolatedRoot });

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
  const sseQueue = await settle(Queue.unbounded<SseEventEnvelope>());

  let sseSeq = 1;
  let currentFence = DOC_FENCE;
  let currentRevision = 1;
  let docsEmpty = false;
  const parseOpenSeq = (openId: string) => {
    const match = /(\d+)$/.exec(openId);
    const num = match ? Number.parseInt(match[1]!, 10) : 1;
    return Number.isSafeInteger(num) && num > 0 ? num : 1;
  };
  const buildTrackedDocs = (
    fence = currentFence,
    changeRevision = currentRevision,
    empty = docsEmpty,
  ): TrackedDocumentSummary[] =>
    empty
      ? []
      : [
          makeTrackedDoc({
            key: DOC_KEY,
            openIncarnationId: fence.incarnationId,
            openSequence: parseOpenSeq(fence.openId),
            revisionSequence: changeRevision,
            title: "Hospital.rvt",
            path: options.documentPath ?? "/models/Hospital.rvt",
            isActive: true,
          }),
          ...(options.secondModel
            ? [
                makeTrackedDoc({
                  key: options.secondModel.key,
                  openIncarnationId: fence.incarnationId,
                  openSequence: parseOpenSeq(fence.openId) + 1,
                  revisionSequence: 1,
                  title: options.secondModel.title,
                  path: `/models/${options.secondModel.title}`,
                  isActive: false,
                }),
              ]
            : []),
        ];

  const rosterQueue = await settle(
    Queue.unbounded<{
      readonly sessions: ReadonlyArray<RevitSessionRef>;
      readonly complete: true;
    }>(),
  );
  await settle(Queue.offer(rosterQueue, { sessions: [makeSessionRef()], complete: true }));
  let seedingProjectHome = !options.asksProjectHome;
  const transportLayer = Layer.succeed(
    RevitTransport,
    exchangeRevitTransport({
      roster: Stream.fromQueue(rosterQueue),
      events: () => Stream.fromQueue(sseQueue),
      listDocs: () => Effect.sync(() => buildTrackedDocs()),
      exchange: (sessionId, request) => {
        if (seedingProjectHome && request.method === "POST" && request.body) {
          const parsed = JSON.parse(request.body) as { key?: string; requestId?: string };
          if (parsed.key === "project.home.get") {
            return jsonReply({
              requestId: parsed.requestId,
              key: "project.home.get",
              verdict: "ok",
              result: options.projectHome
                ? {
                    state: "bound",
                    path: options.projectHome,
                    set: null,
                    from: null,
                    username: "",
                  }
                : { state: "unbound", path: null, set: null, from: null, username: "" },
            });
          }
        }
        return options.exchange(sessionId, request);
      },
    }),
  );

  const desktopLayer = desktopHostLayer(hostOwnership, {
    readRuntime,
    ports: {
      authorityDb: { path: dbPath },
      cacheDb: { path: join(stateDir, "cache.db") },
      blobs: { rootDir: join(stateDir, "blobs") },
      revitTransportLayer: transportLayer,
      ...(options.rhvacRunner && { rhvacRunner: options.rhvacRunner }),
      principalVerifier: {
        authenticateRequest: options.authenticateRequest,
        port: () => port,
        resolveMcpSession: options.mcpSessions
          ? async (bearer: string) => options.mcpSessions!.get(bearer)
          : undefined,
      },
    },
  });

  const core = options.receipts
    ? await settle(Layer.build(desktopLayer).pipe(Scope.provide(scope)))
    : undefined;
  const coreLayer = core ? Layer.succeedContext(core) : desktopLayer;

  const { routes, services, inProc } = makePeAppLayer(
    {
      config: hostOwnership,
      coreLayer,
      readRuntime,
      capabilities: { ...toDesktopCapabilities(hostOwnership), revit: true },
      lifecycle: { handle },
      receipts: core && options.receipts?.(Context.get(core, AuthorityDb)),
      webRoot: options.webRoot ?? null,
      walkHome: options.walkHome,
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
    if (options.onRequest?.(req, res, () => handler(req, res))) return;
    handler(req, res);
  });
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
  const documents = async () => (await settle(fleet.roster)).documents;
  const waitForOpening = async (changeRevision: number) =>
    expect
      .poll(async () => (await documents()).filter(({ act }) => act.key === DOC_KEY), {
        timeout: 5000,
      })
      .toMatchObject([{ act: { key: DOC_KEY, fence: currentFence }, changeRevision }]);
  await waitForOpening(1);
  const machine = Context.get(serviceContext, MachineOwner);
  const waitForMachineAttachment = async () => {
    machine.notify();
    await expect
      .poll(
        () =>
          machineAttachments(machine.current()).some(
            (attachment) =>
              attachment.session === SESSION_ID &&
              attachment.documents?.some((doc) => doc.key === DOC_KEY),
          ),
        { timeout: 25_000 },
      )
      .toBe(true);
  };
  if (!options.asksProjectHome) {
    try {
      await settle(
        fleet.dispatch({
          requestId: `seed-project-home-${Date.now()}`,
          intentSha: "seed" as never,
          sessionId: SESSION_ID,
          key: "project.home.get",
          body: {},
          target: { key: DOC_KEY, fence: currentFence },
          via: null,
        }),
      );
    } finally {
      seedingProjectHome = false;
    }
  }

  const updateDocument = async (event: string, revision: number) => {
    sseSeq++;
    currentRevision = revision;
    docsEmpty = false;
    const doc = buildTrackedDocs(currentFence, revision, false)[0]!;
    await settle(
      Queue.offer(
        sseQueue,
        makeSseEvent(
          sseSeq,
          event === "DocumentChanged" ? SSE_EVENT_TYPES.docChanged : SSE_EVENT_TYPES.docOpened,
          doc as never,
        ),
      ),
    );
    await waitForOpening(revision);
  };
  const loseEvents = async (revision: number) => {
    sseSeq++;
    currentRevision = revision;
    await settle(
      Queue.offer(
        sseQueue,
        makeSseEvent(sseSeq, SSE_EVENT_TYPES.resyncRequired, {
          requestedCursor: sseSeq - 1,
          oldestAvailableCursor: sseSeq,
          latestCursor: sseSeq,
        }),
      ),
    );
    await waitForOpening(revision);
  };
  const reopenDocument = async (openId: string, keyEpoch: number, revision = 1) => {
    const seq = parseOpenSeq(openId);
    const inc =
      keyEpoch > 0 ? `${DOC_FENCE.incarnationId}-e${keyEpoch}` : currentFence.incarnationId;
    const prevKey = DOC_KEY;
    currentFence = { incarnationId: inc, openId: String(seq), keyEpoch: 0 };
    currentRevision = revision;
    docsEmpty = false;
    sseSeq++;
    await settle(
      Queue.offer(
        sseQueue,
        makeSseEvent(sseSeq, SSE_EVENT_TYPES.docClosed, { documentKeyId: prevKey, closed: true }),
      ),
    );
    await updateDocument("snapshot", revision);
    return currentFence;
  };
  const closeDocuments = async () => {
    sseSeq++;
    docsEmpty = true;
    await settle(
      Queue.offer(
        sseQueue,
        makeSseEvent(sseSeq, SSE_EVENT_TYPES.docClosed, {
          documentKeyId: DOC_KEY,
          closed: true,
          removedOpenIds: [currentFence.openId],
        }),
      ),
    );
    await expect.poll(documents, { timeout: 5000 }).toEqual([]);
  };
  const sendFrame = async (change: (frame: { documents: object[] }) => object) => {
    sseSeq++;
    const current = buildTrackedDocs(currentFence, currentRevision, docsEmpty);
    const next = change({ documents: current }) as {
      documents?: Array<Record<string, unknown>>;
      lineage?: Array<Record<string, unknown>>;
    };
    const rawDoc = next.documents?.[0];
    if (rawDoc) {
      const normalized =
        typeof rawDoc.key === "string"
          ? makeTrackedDoc({
              key: rawDoc.key,
              openIncarnationId:
                (rawDoc.fence as { incarnationId?: string } | undefined)?.incarnationId ??
                currentFence.incarnationId,
              openSequence: parseOpenSeq(
                (rawDoc.fence as { openId?: string } | undefined)?.openId ?? currentFence.openId,
              ),
              revisionSequence: currentRevision,
              title: typeof rawDoc.title === "string" ? rawDoc.title : "Hospital.rvt",
              path: typeof rawDoc.path === "string" ? rawDoc.path : "/models/Hospital.rvt",
              isActive: true,
            })
          : (rawDoc as unknown as TrackedDocumentSummary);
      await settle(
        Queue.offer(sseQueue, makeSseEvent(sseSeq, SSE_EVENT_TYPES.docOpened, normalized as never)),
      );
    } else if (!next.lineage?.length) {
      await settle(
        Queue.offer(sseQueue, makeSseEvent(sseSeq, SSE_EVENT_TYPES.docOpened, { bad: true })),
      );
    }
    for (const ev of next.lineage ?? []) {
      sseSeq++;
      await settle(
        Queue.offer(sseQueue, makeSseEvent(sseSeq, SSE_EVENT_TYPES.docLineage, ev as never)),
      );
    }
  };
  const setSessions = async (sessions: ReadonlyArray<RevitSessionRef>) => {
    await settle(Queue.offer(rosterQueue, { sessions, complete: true }));
    await expect
      .poll(async () => (await settle(fleet.roster)).sessions.map((s) => s.sessionId).sort(), {
        timeout: 5000,
      })
      .toEqual(sessions.map((s) => s.sessionId).sort());
  };

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    serviceName: hostOwnership.serviceName,
    isolatedRoot,
    stateDir,
    userHome,
    dbPath,
    fleet,
    machine,
    inProc,
    readRuntime,
    services: serviceContext,
    history: Context.get(serviceContext, CheckpointHistory),
    revitRead: Context.get(serviceContext, RevitRead),
    homeRead: Context.get(serviceContext, HomeRead),
    homesService: Context.get(serviceContext, HomesService),
    advanceWithoutEvent: (revision: number) => {
      currentRevision = revision;
    },
    emitDocumentChanged: (revision: number) => updateDocument("DocumentChanged", revision),
    journal: Context.get(serviceContext, ActionJournal),
    runs: Context.get(serviceContext, RunRegistry),
    authorityDb: Context.get(serviceContext, AuthorityDb),
    currentFence: () => currentFence,
    loseEvents,
    reopenDocument,
    closeDocuments,
    sendFrame,
    setSessions,
    waitForMachineAttachment,
    close: async () => {
      await claimed.handle.release();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await settle(Scope.close(scope, Exit.void));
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

export async function openMcpSession(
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
