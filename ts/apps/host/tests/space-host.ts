import { randomUUID } from "node:crypto";
import type { Touched } from "@pe/host-contracts/agent";
import type { DesktopReadRuntime } from "../src/reads/desktop-reads.ts";
import { NodeHttpServer } from "@effect/platform-node";
import {
  HOST_CONTEXT_HEADER,
  HOST_RUNTIME_SERVICE_HEADER,
  PE_MCP_PATH,
  hostProcessIdentity,
} from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import {
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
} from "@pe/host-contracts/operation-types";
import { productRoot, stateTree } from "@pe/host-contracts/node/service-identity";
import {
  claimServiceHost,
  type ServiceHostHandle,
} from "@positive-energy/sdk-client/pe-service-host";
import { SSE_EVENT_TYPES, type SseEventEnvelope } from "@pe/host-contracts/pe-revit-contract";
import { RevitFleet, RevitTransport, type RevitSessionRef } from "@pe/host-core";
import { closeSharedPeDb, sharedPeDb } from "@pe/host-internal/sqlite";
import { Context, Deferred, Effect, Layer, Queue, Scope, Stream } from "effect";
import { HttpRouter } from "effect/http";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { ActivityHistory } from "../src/activity.ts";
import { makePeAppLayer } from "../src/app.ts";
import { HOST_CONTRACT_VERSION } from "../src/build-stamp.ts";
import { desktopHostLayer } from "../src/compose.ts";
import {
  desktopPeDbPath,
  resolveDesktopHostConfig,
  toDesktopCapabilities,
  type DesktopHostConfigValue,
} from "../src/desktop-config.ts";
import { desktopSpaceRunnerLayer } from "../src/local/index.ts";
import { mintContext } from "../src/page-identity.ts";
import { logHttpResponse } from "../src/request-log.ts";
import {
  ERROR_CODES,
  type JsonValue,
  type OpRequestEnvelope,
} from "@pe/host-contracts/pe-revit-contract";
import {
  makeOpEnvelope,
  makeSseEvent,
  makeTrackedDoc,
} from "../../../packages/host-core/tests/in-memory-layer.ts";
import { captureLogs } from "./capture-logs.ts";
import { settle } from "./settle.ts";
import { RUNNER_BINARY } from "./space-fixtures.ts";
import { DOC, FENCE, REVIT_SAVE_FACTS } from "./space-snapshot-fixtures.ts";

const SESSION = "revit-space-session";
type Context_ = ReturnType<typeof mintContext>;

interface RosterLink {
  readonly key: string;
  readonly fence: { incarnationId: string; openId: string; keyEpoch: number };
  readonly revision: number;
  readonly version?: string;
  readonly placement?: string;
  readonly toHost?: ReadonlyArray<number>;
  readonly unloaded?: boolean;
  readonly basis?: false;
}
export interface RosterState {
  readonly revision: number;
  readonly links: ReadonlyArray<RosterLink> | null;
}

export interface WireLog {
  readonly rehearsals: readonly { via: unknown; target: unknown }[];
  readonly count: () => number;
  readonly keys: () => ReadonlyArray<string>;
  readonly linkReads: () => number;
}

const sessionRef = (): RevitSessionRef => ({
  sessionId: SESSION,
  process: { id: process.pid, startUtcUnixMs: 1_700_000_000_000, instanceId: "inst-space" },
  year: 2026,
  sdkSessionId: "sdk-space-session",
  buildStamp: "space-test",
  selector: { lane: "dev", serviceName: "space-test", sourceRoot: null, installedRoot: null },
});

const waitFor = async (check: () => Promise<boolean>, what: string) => {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${what}`);
};

export async function bootSpaceHost(options: {
  readonly stateRoot: string;
  readonly recordActivity?: boolean;
  readonly desktopRoot?: string;
  readonly doc: string;
  readonly docPath?: string;
  readonly fence: { incarnationId: string; openId: string; keyEpoch: number };
  readonly sessions: boolean;
  readonly copy?: { sessionId: string; fence: RosterLink["fence"] };
  readonly reply: (key: string, body: unknown) => unknown;
  readonly effects?: (
    key: string,
  ) =>
    | { verdict: "ok"; touched: Touched }
    | { verdict: "failed"; code: string; detail: string; touched: Touched }
    | undefined;
  readonly roster?: () => RosterState;
}) {
  const stateDir = options.desktopRoot ?? join(options.stateRoot, "state");
  const userHome = join(options.stateRoot, "user-home");
  const firmHome = join(options.stateRoot, "firm");
  for (const dir of [stateDir, userHome, firmHome]) mkdirSync(dir, { recursive: true });
  const previous = {
    PE_TOOLS_PRODUCT_HOME: process.env.PE_TOOLS_PRODUCT_HOME,
    PE_TOOLS_SHARED_ROOT: process.env.PE_TOOLS_SHARED_ROOT,
    PE_HOST_RUNTIME_ROOT: process.env.PE_HOST_RUNTIME_ROOT,
  };
  process.env.PE_TOOLS_PRODUCT_HOME = userHome;
  process.env.PE_TOOLS_SHARED_ROOT = firmHome;
  process.env.PE_HOST_RUNTIME_ROOT = stateDir;
  const base = resolveDesktopHostConfig();
  const config: DesktopHostConfigValue = {
    ...base,
    rootPath: stateDir,
    stateTree: () => stateTree(stateDir),
  };

  const exchanged: string[] = [];
  const rehearsals: { via: unknown; target: unknown }[] = [];
  let linkReads = 0;
  const rosterState = options.roster ?? (() => ({ revision: 9, links: [] }));
  const parseOpenSeq = (openId: string) => {
    const n = Number.parseInt(openId.replace(/^\D+/, ""), 10);
    return Number.isSafeInteger(n) && n > 0 ? n : 1;
  };
  const makeDoc = (fence = options.fence) => {
    const { revision } = rosterState();
    return makeTrackedDoc({
      key: options.doc,
      openIncarnationId: fence.incarnationId,
      openSequence: parseOpenSeq(fence.openId),
      revisionSequence: revision,
      title: "Space.rvt",
      path: options.docPath ?? "/models/Space.rvt",
      isActive: true,
    });
  };
  const docFrame = (seq: number, fence = options.fence): SseEventEnvelope =>
    makeSseEvent(seq, SSE_EVENT_TYPES.docOpened, makeDoc(fence) as never);
  const status = () => {
    const { revision, links } = rosterState();
    if (links === null) return null;
    const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const observed = (l: RosterLink, link: string | null, version = l.version ?? "lv1") =>
      l.unloaded
        ? {
            placement: { hostDocumentKey: options.doc, linkUniqueId: link },
            documentKey: l.key,
            revision: { kind: "unavailable", reason: "source-unread" },
            toHost: l.toHost ?? IDENTITY,
            availability: "unloaded",
            openWorksets: "",
          }
        : {
            placement: { hostDocumentKey: options.doc, linkUniqueId: link },
            documentKey: l.key,
            revision: {
              kind: "observed",
              changeRevision: l.revision,
              version,
              opening: l.fence,
              ...(l.basis === false
                ? {}
                : {
                    basis: {
                      key: l.key,
                      source: l.key,
                      fence: l.fence,
                      revision: l.revision,
                      ...REVIT_SAVE_FACTS,
                    },
                  }),
            },
            toHost: l.toHost ?? IDENTITY,
            availability: "loaded",
            openWorksets: "",
          };
    return {
      evidence: {
        documentKey: options.doc,
        revision,
        sources: [
          observed({ key: options.doc, fence: options.fence, revision }, null, "v1"),
          ...links.map((l, i) => observed(l, l.placement ?? `inst-${String.fromCharCode(97 + i)}`)),
        ],
      },
    };
  };
  let rosterSeq = 1;
  const sse = await settle(Queue.unbounded<SseEventEnvelope>());
  const roster = await settle(
    Queue.unbounded<{ sessions: ReadonlyArray<RevitSessionRef>; complete: true }>(),
  );
  const sessions = options.sessions ? [sessionRef()] : [];
  const copyEvents = await settle(Queue.unbounded<SseEventEnvelope>());
  if (options.copy) {
    const first = sessionRef();
    sessions.push({
      ...first,
      sessionId: options.copy.sessionId,
      sdkSessionId: "sdk-copy",
      process: { ...first.process, id: first.process.id + 1, instanceId: "inst-copy" },
    });
  }
  await settle(Queue.offer(roster, { sessions, complete: true }));
  const invokeOp = (_sessionId: string, request: OpRequestEnvelope) => {
    const key = request.opName;
    const requestId = request.requestId;
    const meta =
      request.metadata && typeof request.metadata === "object" && !Array.isArray(request.metadata)
        ? (request.metadata as Record<string, unknown>)
        : {};
    const target = request.expectedFence
      ? {
          key: request.expectedFence.documentKeyId,
          fence: {
            incarnationId: request.expectedFence.openIncarnationId,
            openId: String(request.expectedFence.openSequence),
            keyEpoch: 0,
          },
        }
      : undefined;
    if (key === "revit.detail.space-status") {
      linkReads++;
      const result = status();
      return Effect.succeed(
        result
          ? makeOpEnvelope({
              requestId,
              opName: key,
              verdict: "committed",
              effectKnowledge: "confirmed",
              result: result as unknown as JsonValue,
            })
          : makeOpEnvelope({
              requestId,
              opName: key,
              verdict: "failed",
              effectKnowledge: "unchanged",
              error: {
                code: ERROR_CODES.INTERNAL_ERROR,
                message: "Revit could not read its links",
                retryable: false,
              },
            }),
      );
    }
    if (key === "project.home.get") {
      return Effect.succeed(
        makeOpEnvelope({
          requestId,
          opName: key,
          verdict: "committed",
          effectKnowledge: "confirmed",
          result: { state: "unbound", path: null, set: null, from: null, username: "test" },
        }),
      );
    }
    exchanged.push(key);
    if (key === NATIVE_REHEARSAL) rehearsals.push({ via: meta.via, target });
    const result =
      key === "host.ops.catalog"
        ? {
            hostContractVersion: HOST_CONTRACT_VERSION,
            keys: ["host.ops.catalog", NATIVE_REHEARSAL],
          }
        : (options.reply(key, request.input) ?? {});
    const effects = options.effects?.(key);
    const metadata: Record<string, JsonValue> = {};
    if (effects?.touched !== undefined) metadata.touched = effects.touched as JsonValue;
    if (effects && target) metadata.ranOn = target as JsonValue;
    if (effects?.verdict === "failed") {
      return Effect.succeed(
        makeOpEnvelope({
          requestId,
          opName: key,
          verdict: "failed",
          effectKnowledge: "unchanged",
          error: {
            code: ERROR_CODES.INTERNAL_ERROR,
            message: String((effects as { detail?: unknown }).detail ?? "Failed"),
            retryable: false,
          },
          ...(Object.keys(metadata).length ? { metadata } : {}),
        }),
      );
    }
    return Effect.succeed(
      makeOpEnvelope({
        requestId,
        opName: key,
        verdict: "committed",
        effectKnowledge: "confirmed",
        result: result as JsonValue,
        ...(Object.keys(metadata).length ? { metadata } : {}),
      }),
    );
  };
  const transport = Layer.succeed(
    RevitTransport,
    RevitTransport.of({
      roster: Stream.fromQueue(roster),
      events: (id) => Stream.fromQueue(id === SESSION ? sse : copyEvents),
      listDocs: (id) =>
        Effect.sync(() => [
          makeDoc(id === SESSION ? options.fence : (options.copy?.fence ?? options.fence)),
        ]),
      invokeOp,
      getOp: (_id, requestId) =>
        Effect.succeed(
          makeOpEnvelope({
            requestId,
            opName: "op.unknown",
            verdict: "rejected",
            error: { code: ERROR_CODES.OP_NOT_FOUND, message: "Unknown", retryable: false },
          }),
        ),
      cancelOp: (_id, requestId) =>
        Effect.succeed({
          requestId,
          productId: "Pe.Tools",
          cancelRequested: false,
          alreadySettled: false,
        }),
    }),
  );

  const scope = Scope.makeUnsafe();
  const server = createServer();
  let port = 0;
  const handle = Deferred.makeUnsafe<ServiceHostHandle>();
  const dbPath = desktopPeDbPath(config);
  const activity = options.recordActivity ? new ActivityHistory(sharedPeDb(dbPath)) : undefined;
  const readRuntime: DesktopReadRuntime = {};
  const coreLayer = desktopHostLayer(config, {
    readRuntime,
    ports: {
      authorityDb: { path: dbPath },
      ...(options.desktopRoot
        ? {}
        : {
            cacheDb: { path: join(stateDir, "cache.db") },
            blobs: { rootDir: join(stateDir, "blobs") },
          }),
      revitTransportLayer: transport,
      principalVerifier: { port: () => port },
      spaceRunner: desktopSpaceRunnerLayer({ config, command: { executable: RUNNER_BINARY } }),
    },
  });
  const { routes, services, inProc } = makePeAppLayer(
    {
      config,
      coreLayer,
      readRuntime,
      activity,
      capabilities: { ...toDesktopCapabilities(config), revit: true },
      lifecycle: { handle },
      webRoot: null,
    },
    () => port,
  );
  const logs = captureLogs();
  const context = await settle(
    Layer.build(
      services.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeHttpServer.layerHttpServices, coreLayer, logs.layer)),
      ),
    ).pipe(Scope.provide(scope)),
  );
  const provided = Layer.succeedContext(context);
  const http = await settle(
    HttpRouter.toHttpEffect(routes.pipe(Layer.provide(provided))).pipe(Scope.provide(scope)),
  );
  const handler = await settle(
    NodeHttpServer.makeHandler(http, { scope, middleware: logHttpResponse }).pipe(
      Effect.provide(provided),
    ),
  );
  server.on("request", (req, res) => handler(req, res));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  port = address && typeof address !== "string" ? address.port : 0;
  const claimed = await claimServiceHost(productRoot(base), {
    name: config.serviceName,
    port,
    version: "0.0.0-test",
    lane: config.lane,
    sourceRoot: config.sourceRoot ?? undefined,
    executablePath: process.execPath,
    shutdown: hostProcessIdentity.shutdownPath,
    health: hostProcessIdentity.healthPath,
    policy: { evicts: [] },
  });
  if (!claimed.claimed) throw new Error("Could not claim the isolated test host");
  Deferred.doneUnsafe(handle, Effect.succeed(claimed.handle));

  const fleet = Context.get(context, RevitFleet);
  const documentOpen = async () =>
    (await settle(fleet.roster)).documents.some((d) => d.act.key === options.doc);
  if (options.sessions) await waitFor(documentOpen, "the Revit document to open");
  const openings = async () =>
    (await settle(fleet.roster)).documents
      .filter((d) => d.act.key === options.doc)
      .map((d) => d.act.fence.openId);
  if (options.copy) await waitFor(async () => (await openings()).length === 2, "both copies");
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = (who: Context_) => ({
    "content-type": "application/json",
    [HOST_RUNTIME_SERVICE_HEADER]: config.serviceName,
    [HOST_CONTEXT_HEADER]: reveal(who),
  });

  return {
    stateDir,
    logs: logs.lines,
    inProc,
    context,
    readRuntime,
    dbPath,
    activity,
    baseUrl,
    openings,
    wire: {
      rehearsals,
      count: () => exchanged.length,
      keys: () => [...exchanged],
      linkReads: () => linkReads,
    } satisfies WireLog,
    http: async (
      path: string,
      body: unknown,
      who: Context_,
      target?: { document: string },
      extra: Record<string, string> = {},
    ) => {
      const res = await fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: {
          ...headers(who),
          ...extra,
          ...(target
            ? {
                [HOST_RPC_DOCUMENT_KEY_HEADER]: target.document,
                [HOST_RPC_BRIDGE_SESSION_HEADER]: SESSION,
              }
            : {}),
        },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      let json: any = null;
      try {
        json = JSON.parse(text);
      } catch {}
      return { status: res.status, text, json };
    },
    get: async (path: string, who: Context_, extra: Record<string, string> = {}) => {
      const res = await fetch(`${baseUrl}${path}`, { headers: { ...headers(who), ...extra } });
      return { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) };
    },
    mcp: async () => {
      const post = (sessionId: string | null, payload: unknown) =>
        fetch(`${baseUrl}${PE_MCP_PATH}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...(sessionId ? { "mcp-session-id": sessionId } : {}),
          },
          body: JSON.stringify(payload),
        });
      const init = await post(null, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "space-offline-test", version: "1.0.0" },
        },
      });
      if (init.status !== 200)
        throw new Error(`MCP initialize: ${init.status} ${await init.text()}`);
      const sessionId = init.headers.get("mcp-session-id")!;
      let id = 2;
      return {
        callTool: async (name: string, args: Record<string, unknown>) => {
          const res = await post(sessionId, {
            jsonrpc: "2.0",
            id: id++,
            method: "tools/call",
            params: { name, arguments: args },
          });
          const text = await res.text();
          const rpc = JSON.parse(text) as {
            result?: { isError?: boolean; content?: Array<{ text?: string }> };
          };
          const inner = rpc.result?.content?.[0]?.text ?? "";
          let parsed: Record<string, any> = {};
          try {
            parsed = JSON.parse(inner);
          } catch {
            parsed = { raw: inner };
          }
          return { isError: Boolean(rpc.result?.isError || parsed.isError), parsed, text };
        },
      };
    },
    rosterChanged: async () => {
      const { revision } = rosterState();
      await settle(Queue.offer(sse, docFrame(++rosterSeq)));
      await waitFor(async () => {
        const { documents } = await settle(fleet.roster);
        return documents.find((d) => d.act.key === options.doc)?.changeRevision === revision;
      }, "the roster to report the new model state");
    },
    connectRevit: async () => {
      await settle(Queue.offer(roster, { sessions: [sessionRef()], complete: true }));
      await waitFor(documentOpen, "the Revit document to open");
      let last = -1;
      while (last !== exchanged.length) {
        last = exchanged.length;
        await new Promise((r) => setTimeout(r, 300));
      }
    },
    close: async () => {
      await claimed.handle.release();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await settle(Scope.close(scope, { _tag: "Success", value: undefined } as never));
      closeSharedPeDb(dbPath);
      for (const [key, value] of Object.entries(previous))
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    },
  };
}

const readPeDb = <T>(host: { readonly dbPath: string }, read: (db: DatabaseSync) => T) => {
  const db = new DatabaseSync(host.dbPath, { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
};
export const peDbAll = <Row>(
  host: { readonly dbPath: string },
  sql: string,
  ...params: SQLInputValue[]
) => readPeDb(host, (db) => db.prepare(sql).all(...params) as Row[]);
export const peDbGet = <Row>(
  host: { readonly dbPath: string },
  sql: string,
  ...params: SQLInputValue[]
) => readPeDb(host, (db) => db.prepare(sql).get(...params) as Row | undefined);

type DesignVerb = "list" | "get" | "fork" | "edit" | "adopt";
type Surface = Pick<Awaited<ReturnType<typeof bootSpaceHost>>, "http" | "get">;
export async function action(
  host: Surface,
  who: Context_,
  key: string,
  target: object,
  input: object,
) {
  const id = randomUUID();
  const reply = await host.http("/actions", { id, key, target, input }, who);
  while (reply.json?.state === "running") {
    const { bytes } = await host.get("/actions?id=" + id + "&wait=30000", who);
    reply.text = new TextDecoder().decode(bytes);
    [reply.json] = JSON.parse(reply.text);
  }
  return reply;
}
export const design = async (host: Surface, who: Context_, verb: DesignVerb, input: object) => {
  const key = "alternatives." + verb;
  if (verb === "get" || verb === "list") {
    const { status, text, json } = await host.http("/call", { key, request: input }, who);
    return { ok: status === 200, text, value: json };
  }
  const { text, json } = await action(host, who, key, { kind: "host" }, input);
  return { ok: json?.state === "succeeded", text, value: json?.result };
};
export const designed = async (...args: Parameters<typeof design>) => {
  const { ok, text, value } = await design(...args);
  if (!ok) throw new Error(`alternatives.${args[2]}: ${text}`);
  return value;
};

export const NATIVE_REHEARSAL = "rehearsal.native-run";
export type RehearsalAsk = { run: string; alternative: { id: string; revision: number } };

export const bootRehearsalHost = async (
  prefix: string,
  other: (key: string, body: unknown) => unknown = () => null,
) => {
  const stateRoot = mkdtempSync(join(tmpdir(), prefix));
  const state = { next: (_req: RehearsalAsk): unknown => null };
  const host = await bootSpaceHost({
    stateRoot,
    doc: DOC,
    fence: FENCE,
    sessions: true,
    reply: (key, body) =>
      key === NATIVE_REHEARSAL ? state.next(body as RehearsalAsk) : other(key, body),
  });
  const human = mintContext({ kind: "human", via: "local" });
  const alternative = async (name: string) => {
    const p0 = (await host.http("/pe/history", { kind: "captured", document: DOC }, human)).json;
    const alt = await designed(host, human, "fork", { document: DOC, point: p0.id, name });
    return { id: alt.alternativeId as string, revision: 0 };
  };
  const call = (key: string, request: unknown, as: Context_ = human) =>
    host.http("/call", { key, request }, as, { document: DOC });
  const close = async () => {
    await host.close();
    rmSync(stateRoot, { recursive: true, force: true });
  };
  return { host, state, alternative, call, close };
};
