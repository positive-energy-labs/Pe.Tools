/**
 * A real desktop host for Space tests: `desktopHostLayer` + `makePeAppLayer` on a loopback port, real
 * `pe.db`, cache and CAS under one state folder (reopened by the next boot), the real built
 * `Pe.Space.Runner`, and a scripted Revit transport that counts every exchange it is asked for.
 *
 * The scripted roster speaks as SDK `0.1.0-beta.248` does: top-level documents only, each with
 * `hosts: []`, and never a row for a loaded link. The links loaded in the host are what Revit
 * answers to `revit.detail.space-status` (its sources as a capture records them).
 */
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
import {
  type ServiceHostHandle,
  serviceCredentials,
} from "@pe/host-contracts/node/service-credentials";
import { productRoot, stateTree } from "@pe/host-contracts/node/service-identity";
import { RevitFleet, RevitTransport, type RevitSessionRef, type WireRequest } from "@pe/host-core";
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
import { settle } from "./settle.ts";
import { RUNNER_BINARY } from "./space-fixtures.ts";
import { DOC, FENCE } from "./space-snapshot-fixtures.ts";

const SESSION = "revit-space-session";
const encoder = new TextEncoder();
type Context_ = ReturnType<typeof mintContext>;

/** One link loaded in the host document, at its own opening and revision. */
/**
 * One link placement as Revit reads it (C# `SourceObservation`): the document it places, at which
 * opening and revision, under which instance and transform. A capture binds every field, so a test
 * names the placements and transforms its captures read (`inst-a`, `inst-b`, ... and identity when
 * omitted). `unloaded` is a placement Revit reads with no document; `basis: false` is a loaded row
 * Revit reports without the basis a capture needs (an incomplete reading). `version` is the
 * document's version GUID (`lv1` when omitted, as the snapshot fixtures record it).
 */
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
  /** Every native exchange except the link read (`revit.detail.space-status`), counted apart. */
  readonly rehearsals: readonly { via: unknown; target: unknown }[];
  readonly count: () => number;
  readonly keys: () => ReadonlyArray<string>;
  /** The link reads Space made: one per live state it weighed captures against. */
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
  /**
   * A seed for a real host names that host's own state root here, and the host keeps its caches and
   * blobs where a desktop host does, so the real host restarted over the same root opens them.
   * Unnamed, state lives under `<stateRoot>/state` with the cache and blobs at its top, for tests
   * that evict or remove them by path.
   */
  readonly desktopRoot?: string;
  readonly doc: string;
  /** Optional on-disk path reported for the open document (defaults to `/models/Space.rvt`). */
  readonly docPath?: string;
  readonly fence: { incarnationId: string; openId: string; keyEpoch: number };
  /** Whether a Revit session with the document open is in the roster at boot. */
  readonly sessions: boolean;
  /** A second session holding another open copy, sorted by session id in the real fleet. */
  readonly copy?: { sessionId: string; fence: RosterLink["fence"] };
  /** The op result for a dispatched native key, or null for an empty result. */
  readonly reply: (key: string, body: unknown) => unknown;
  readonly effects?: (
    key: string,
  ) =>
    | { verdict: "ok"; touched: Touched }
    | { verdict: "failed"; code: string; detail: string; touched: Touched }
    | undefined;
  /**
   * The model Revit reports: the host document's change revision (its roster row, read at boot and
   * on every `rosterChanged()`) and the links loaded in it, which Revit reports whenever Space reads
   * its sources (`revit.detail.space-status`). `links: null` is a Revit that cannot report them (the
   * read fails). Default: revision 9 and no links.
   */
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
  const docFrame = (seq: number, fence = options.fence) => {
    const { revision } = rosterState();
    return JSON.stringify({
      event: "snapshot",
      incarnationId: fence.incarnationId,
      seq,
      documents: [
        {
          openId: fence.openId,
          key: options.doc,
          source: options.doc,
          fence,
          title: "Space.rvt",
          path: options.docPath ?? "/models/Space.rvt",
          isActive: true,
          isFamilyDocument: false,
          changeRevision: revision,
          projectHome: null,
          hosts: [],
        },
      ],
    });
  };
  /** Revit's sources now, as `SpaceView.Status` reports them: the host, then each loaded link. */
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
                : { basis: { key: l.key, source: l.key, fence: l.fence, revision: l.revision } }),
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
  let rosterSeq = 0;
  const sse = await settle(Queue.unbounded<string>());
  await settle(Queue.offer(sse, docFrame(rosterSeq)));
  const roster = await settle(
    Queue.unbounded<{ sessions: ReadonlyArray<RevitSessionRef>; complete: true }>(),
  );
  const sessions = options.sessions ? [sessionRef()] : [];
  const copyEvents = await settle(Queue.unbounded<string>());
  if (options.copy) {
    const first = sessionRef();
    sessions.push({
      ...first,
      sessionId: options.copy.sessionId,
      sdkSessionId: "sdk-copy",
      process: { ...first.process, id: first.process.id + 1, instanceId: "inst-copy" },
    });
    await settle(Queue.offer(copyEvents, docFrame(0, options.copy.fence)));
  }
  await settle(Queue.offer(roster, { sessions, complete: true }));
  const exchange = (_sessionId: string, request: WireRequest) => {
    const body = request.body ? (JSON.parse(request.body) as Record<string, unknown>) : {};
    const key = String(body.key ?? "");
    const requestId = String(body.requestId ?? "");
    if (key === "revit.detail.space-status") {
      linkReads++;
      const result = status();
      return Effect.succeed(
        result
          ? {
              status: 200,
              body: encoder.encode(JSON.stringify({ requestId, key, verdict: "ok", result })),
            }
          : {
              status: 500,
              body: encoder.encode(
                JSON.stringify({
                  requestId,
                  key,
                  verdict: "failed",
                  error: { code: "space.status", message: "Revit could not read its links" },
                }),
              ),
            },
      );
    }
    exchanged.push(key || request.path);
    if (key === NATIVE_REHEARSAL) rehearsals.push({ via: body.via, target: body.target });
    const result =
      key === "host.ops.catalog"
        ? {
            hostContractVersion: HOST_CONTRACT_VERSION,
            keys: ["host.ops.catalog", NATIVE_REHEARSAL],
          }
        : (options.reply(key, body.body) ?? {});
    const effects = options.effects?.(key);
    return Effect.succeed({
      status: effects?.verdict === "failed" ? 500 : 200,
      body: encoder.encode(
        JSON.stringify({
          requestId,
          key,
          verdict: "ok",
          ...effects,
          ...(effects ? { ranOn: body.target } : {}),
          ...(effects?.verdict === "failed" ? {} : { result }),
        }),
      ),
    });
  };
  const transport = Layer.succeed(
    RevitTransport,
    RevitTransport.of({
      roster: Stream.fromQueue(roster),
      events: (id) => Stream.fromQueue(id === SESSION ? sse : copyEvents),
      exchange,
    }),
  );

  const scope = Scope.makeUnsafe();
  const server = createServer();
  let port = 0;
  const handle = Deferred.makeUnsafe<ServiceHostHandle>();
  const dbPath = desktopPeDbPath(config);
  const activity = options.recordActivity ? new ActivityHistory(sharedPeDb(dbPath)) : undefined;
  // One runtime for the read door and the routes that fill it, as `plugin.ts` shares it.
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
  const context = await settle(
    Layer.build(
      services.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeHttpServer.layerHttpServices, coreLayer)),
      ),
    ).pipe(Scope.provide(scope)),
  );
  const provided = Layer.succeedContext(context);
  const http = await settle(
    HttpRouter.toHttpEffect(routes.pipe(Layer.provide(provided))).pipe(Scope.provide(scope)),
  );
  const handler = await settle(
    NodeHttpServer.makeHandler(http, { scope }).pipe(Effect.provide(provided)),
  );
  server.on("request", (req, res) => handler(req, res));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  port = address && typeof address !== "string" ? address.port : 0;
  const claimed = await serviceCredentials.claimServiceHost(productRoot(base), {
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
    /**
     * Revit reports `roster()` anew (a snapshot frame); waits until the host's roster holds its host
     * revision. A link change alone moves no roster row: only the next link read sees it.
     */
    rosterChanged: async () => {
      const { revision } = rosterState();
      await settle(Queue.offer(sse, docFrame(++rosterSeq)));
      await waitFor(async () => {
        const { documents } = await settle(fleet.roster);
        return documents.find((d) => d.act.key === options.doc)?.changeRevision === revision;
      }, "the roster to report the new model state");
    },
    /** A Revit session with the document open joins the roster; waits until the wire is quiet. */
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

/** Read the host's own pe.db straight from disk, read-only: never through the doors under test. */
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

/** The native rehearsal's wire key: only `dispatchRehearsal` sends it. */
export const NATIVE_REHEARSAL = "rehearsal.native-run";
/** What the host asks Revit to rehearse: the run it bound and the alternative at its revision. */
export type RehearsalAsk = { run: string; alternative: { id: string; revision: number } };

/**
 * A host over DOC whose Revit answers the native rehearsal with `state.next` and any other key with
 * `other`; `alternative` forks one from a captured point, `call` goes through `/call`.
 */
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
    const alt = await host.http("/pe/alternatives", { document: DOC, point: p0.id, name }, human);
    if (alt.status !== 200) throw new Error(`fork ${name}: ${alt.status} ${alt.text}`);
    return { id: alt.json.alternativeId as string, revision: 0 };
  };
  const call = (key: string, request: unknown, as: Context_ = human) =>
    host.http("/call", { key, request }, as, { document: DOC });
  const close = async () => {
    await host.close();
    rmSync(stateRoot, { recursive: true, force: true });
  };
  return { host, state, alternative, call, close };
};
