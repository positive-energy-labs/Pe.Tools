import type { Caller } from "@pe/host-contracts/agent";
import { PE_MCP_PATH } from "@pe/host-contracts/contracts";
import {
  IN_PROC_BASE_URL,
  RequestIdentity,
  type InProcDoor,
  type RequestIdentityValue,
} from "@pe/host-core";
import {
  createPeaMcpServer,
  inProcessToolHost,
  SUPPORTED_PROTOCOL_VERSIONS,
  WebStandardStreamableHTTPServerTransport,
} from "@pe/mcps/server";
import { Effect, Option } from "effect";
import { HttpEffect, HttpRouter, HttpServer } from "effect/http";
import { randomUUID } from "node:crypto";
import { requireHostMount } from "./command-registry.ts";
import { instrumentHostMcp } from "./mcp-analytics.ts";
import { ReceiptExport, type ReceiptExporter } from "./receipt-export.ts";

/*
 * `/pe/mcp`: Pea's MCP door (ADR 0072, P-009). It sits outside the in-process Pe door
 * (`app.ts` mounts it beside `peInnerRoutes`), and every tool call reaches Pe through
 * `inProc.handle` under the verified identity of the HTTP request that carried that call: no
 * ambient async context, no minted context tokens, and no loopback `127.0.0.1` HTTP.
 */

// Every version the SDK negotiates: T3's engines connect here over HTTP with their own version
// (Codex's is older than the SDK's latest), and the SDK answers each in the version it agreed.
const supported = (version: unknown) =>
  typeof version === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(version);

/** A T3 thread keeps one session across its turns, both owner (Pea) and read-only client turns. */
const t3ThreadOf = (caller: Caller): string | undefined => {
  if (caller.kind === "pea") return caller.thread;
  if (
    caller.kind === "external-mcp" &&
    caller.label === "t3-client" &&
    caller.context.startsWith("t3:client:")
  )
    return caller.context.slice("t3:client:".length).split(":", 1)[0];
  return undefined;
};

/** Who may keep using a session: a paired device, a T3 thread, else the exact transport opener. */
const principalKey = (caller: Caller) => {
  const device =
    caller.kind === "human" || caller.kind === "external-mcp" ? caller.device : undefined;
  if (device) return JSON.stringify(["device", device]);
  const thread = t3ThreadOf(caller);
  return JSON.stringify(thread !== undefined ? ["t3", thread] : ["opener", caller]);
};

const error = (status: number, message: string) =>
  Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message } }, { status });

/** One JSON-RPC message's id, when it is a request (a notification has none). */
const rpcIdOf = (body: unknown): string | number | undefined => {
  const id = body && typeof body === "object" && "id" in body ? body.id : undefined;
  return typeof id === "string" || typeof id === "number" ? id : undefined;
};

/** The same request, addressed to the in-process door (`IN_PROC_BASE_URL`), body read once. */
const toInProc = async (request: Request): Promise<Request> => {
  const url = new URL(request.url);
  const body =
    request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
  return new Request(new URL(`${url.pathname}${url.search}`, IN_PROC_BASE_URL), {
    method: request.method,
    headers: request.headers,
    body,
    signal: request.signal,
    redirect: request.redirect,
  });
};

type McpServer = Awaited<ReturnType<typeof createPeaMcpServer>>;
type Session = {
  readonly principal: string;
  /**
   * The identity every tool call of a non-T3 session runs under: an external MCP client (preserving
   * paired `device` when the opener was a paired device; unpaired clients stay strictly read-only).
   */
  readonly external: RequestIdentityValue["caller"] | undefined;
  readonly externalReadOnly: boolean;
  /** In-flight requests of this session, by JSON-RPC id: whose identity a tool call runs under. */
  readonly hops: Map<string | number, RequestIdentityValue>;
  readonly transport: WebStandardStreamableHTTPServerTransport;
  readonly server: McpServer;
  readonly analytics: ReturnType<typeof instrumentHostMcp> | undefined;
};

/** The identity one tool call runs under: the hop's own, with the engine's call id on Pea's run. */
const callIdentity = (
  session: Session,
  hop: RequestIdentityValue,
  engineCallId: string | undefined,
): RequestIdentityValue => {
  if (session.external)
    return Object.freeze({
      requestId: randomUUID(),
      caller: session.external,
      readOnly: session.externalReadOnly || hop.readOnly,
    });
  const caller = hop.caller;
  // T3's bearer proves the run; the engine's call id only names a call inside it.
  const named =
    engineCallId && caller.kind === "pea" && caller.run
      ? Object.freeze({ ...caller, run: Object.freeze({ ...caller.run, engineCallId }) })
      : caller;
  return Object.freeze({ requestId: hop.requestId, caller: named, readOnly: hop.readOnly });
};

function createMcpDoor(
  inProc: InProcDoor,
  publicBaseUrl: () => string,
  telemetry: ReceiptExporter | undefined,
) {
  const sessions = new Map<string, Session>();
  const close = async (session: Session) => {
    await session.server.close();
  };
  return {
    async fetch(request: Request, identity: RequestIdentityValue): Promise<Response> {
      // A browser never holds an MCP session: its requests carry fetch metadata a page can forge
      // the rest of, so refuse them before any session is read (cross-site POSTs to loopback).
      if (request.headers.has("origin") || request.headers.has("sec-fetch-site"))
        return error(403, "A browser cannot open or use an MCP session.");
      const protocol = request.headers.get("mcp-protocol-version");
      if (protocol !== null && !supported(protocol))
        return error(400, "Unsupported MCP protocol version.");
      const id = request.headers.get("mcp-session-id");
      let session = id ? sessions.get(id) : undefined;
      if (id && !session) return error(404, "Unknown MCP session.");
      if (session && session.principal !== principalKey(identity.caller))
        return error(403, "MCP session is bound to a different principal or caller context.");
      if (request.method !== "POST" && request.method !== "DELETE")
        return new Response(null, { status: 405, headers: { allow: "POST, DELETE" } });
      let body: unknown;
      if (request.method === "POST") {
        try {
          body = await request.json();
        } catch {
          return error(400, "Expected one JSON-RPC message.");
        }
        if (!body || typeof body !== "object" || Array.isArray(body))
          return error(400, "Expected one JSON-RPC message.");
      }
      if (!session) {
        if (
          !body ||
          typeof body !== "object" ||
          !("method" in body) ||
          body.method !== "initialize"
        )
          return error(400, "Initialize an MCP session first.");
        if (
          !("params" in body) ||
          !body.params ||
          typeof body.params !== "object" ||
          !("protocolVersion" in body.params) ||
          !supported(body.params.protocolVersion)
        )
          return error(400, "Unsupported MCP protocol version.");
        const t3 = t3ThreadOf(identity.caller) !== undefined;
        // A paired client person reads Pe; it is never promoted to an MCP caller context.
        if (!t3 && identity.caller.kind === "human" && identity.readOnly)
          return error(403, "A client session reads Pe; it cannot open an MCP session.");
        if (!t3 && identity.caller.kind !== "human" && identity.caller.kind !== "anonymous")
          return error(403, `A ${identity.caller.kind} caller cannot open an MCP session.`);
        // T3's thread bearer already named Pea or a read-only t3-client; any other opener becomes
        // an external MCP client of its own, labelled with the client it said it was.
        const info = (body.params as { clientInfo?: { name?: unknown } }).clientInfo;
        const openerDevice = identity.caller.kind === "human" ? identity.caller.device : undefined;
        const external: Session["external"] = t3
          ? undefined
          : Object.freeze({
              kind: "external-mcp",
              context: randomUUID(),
              label: typeof info?.name === "string" ? info.name : "MCP client",
              ...(openerDevice !== undefined ? { device: openerDevice } : {}),
            });
        const externalReadOnly = !openerDevice || identity.readOnly;
        const hops: Session["hops"] = new Map();
        // Filled once the session object exists; tool calls only arrive after `connect`.
        let opened: Session | undefined;
        const server = await createPeaMcpServer({
          t3: identity.caller.kind === "pea",
          open: ({ requestId, engineCallId, signal }) => {
            const hop = hops.get(requestId);
            if (!opened || !hop) throw Error("This tool call arrived on no verified request.");
            const callerIdentity = callIdentity(opened, hop, engineCallId);
            return inProcessToolHost({
              handle: async (call) => inProc.handle(await toInProc(call), callerIdentity),
              caller: callerIdentity.caller,
              publicBaseUrl: publicBaseUrl(),
              signal,
            });
          },
        });
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: randomUUID,
          enableJsonResponse: true,
          onsessioninitialized: (sessionId) => {
            sessions.set(sessionId, opened!);
          },
          onsessionclosed: (sessionId) => {
            sessions.delete(sessionId);
          },
        });
        opened = session = {
          principal: principalKey(identity.caller),
          external,
          externalReadOnly,
          hops,
          transport,
          server,
          analytics: telemetry ? instrumentHostMcp(server, telemetry) : undefined,
        };
        try {
          await server.connect(transport);
        } catch (cause) {
          await server.close();
          throw cause;
        }
      }
      // HTTP disconnect does not cancel admitted work. The SDK owns protocol cancellation.
      const live = session;
      const rpcId = rpcIdOf(body);
      if (rpcId !== undefined) {
        // One JSON-RPC message per POST: its id names this request's identity to the tool call
        // it carries. A client reusing an in-flight id would mix two callers: refuse it.
        if (live.hops.has(rpcId)) return error(409, "That JSON-RPC id is already in flight.");
        live.hops.set(rpcId, identity);
      }
      try {
        const handle = () => live.transport.handleRequest(request, { parsedBody: body });
        const response = live.analytics
          ? await live.analytics.run(rpcId, live.external ?? identity.caller, handle)
          : await handle();
        if (!live.transport.sessionId) await close(live);
        return response;
      } finally {
        if (rpcId !== undefined) live.hops.delete(rpcId);
      }
    },
    async close() {
      await Promise.all([...sessions.values()].map(close));
      sessions.clear();
    },
  };
}

/** Pea's MCP door over the host's in-process Pe door. */
export const mcpRoute = (inProc: InProcDoor) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      const telemetry = Option.getOrUndefined(yield* Effect.serviceOption(ReceiptExport));
      const server = Option.getOrUndefined(yield* Effect.serviceOption(HttpServer.HttpServer));
      // Model-facing links name the host's real loopback address; calls never use it.
      const publicBaseUrl = () =>
        `http://127.0.0.1:${server && server.address._tag !== "UnixPathAddress" ? server.address.port : 0}`;
      const door = createMcpDoor(inProc, publicBaseUrl, telemetry);
      yield* Effect.addFinalizer(() => Effect.promise(() => door.close()));
      yield* router.add(...requireHostMount("*", PE_MCP_PATH, "Command").address, () =>
        Effect.gen(function* () {
          const identity = yield* RequestIdentity;
          return yield* HttpEffect.fromWebHandler((request) => door.fetch(request, identity));
        }),
      );
    }),
  );
