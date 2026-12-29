import type { Caller } from "@pe/host-contracts/agent";
import { PE_MCP_PATH } from "@pe/host-contracts/contracts";
import { RequestIdentity, type InProcDoor, type RequestIdentityValue } from "@pe/host-core";
import {
  createPeaMcpServer,
  inProcessToolHost,
  SUPPORTED_PROTOCOL_VERSIONS,
  WebStandardStreamableHTTPServerTransport,
} from "@pe/mcps/server";
import { Effect, Option } from "effect";
import { HttpEffect, HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import { createHash, randomUUID } from "node:crypto";
import { requireHostMount } from "./command-registry.ts";
import { instrumentHostMcp } from "./mcp-analytics.ts";
import { ReceiptExport, type ReceiptExporter } from "./receipt-export.ts";

export const PE_MCP_PROTECTED_RESOURCE_PATH = `/.well-known/oauth-protected-resource${PE_MCP_PATH}`;

const firstHeaderValue = (value: string | undefined): string | undefined =>
  value?.split(",", 1)[0]?.trim() || undefined;

export function requestPublicOrigin(
  headers: Readonly<Record<string, string | undefined>>,
  port: number,
  directLoopback: boolean,
): string {
  if (!directLoopback) {
    const rawHost = firstHeaderValue(headers["x-forwarded-host"] ?? headers.host);
    const rawProto = firstHeaderValue(headers["x-forwarded-proto"])?.toLowerCase();
    const proto = rawProto === "http" || rawProto === "https" ? rawProto : "https";
    if (rawHost && !/[\s/@\\]/.test(rawHost)) {
      try {
        return new URL(`${proto}://${rawHost}`).origin;
      } catch {}
    }
  }
  if (port > 0) return `http://127.0.0.1:${port}`;
  const localHost = firstHeaderValue(headers.host);
  if (localHost && !/[\s/@\\]/.test(localHost)) {
    try {
      return new URL(`http://${localHost}`).origin;
    } catch {}
  }
  return "http://127.0.0.1:0";
}

function webRequestPublicOrigin(request: Request, fallbackPort: number): string {
  const headers: Record<string, string | undefined> = {};
  request.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  const directLoopback =
    !headers["x-forwarded-proto"] &&
    !headers["x-forwarded-host"] &&
    !headers["x-forwarded-for"] &&
    !headers["tailscale-user-login"];
  return requestPublicOrigin(headers, fallbackPort, directLoopback);
}

const supported = (version: unknown) =>
  typeof version === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(version);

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

const principalKey = (caller: Caller) => {
  const device =
    caller.kind === "human" || caller.kind === "external-mcp" ? caller.device : undefined;
  if (device) return JSON.stringify(["device", device]);
  const thread = t3ThreadOf(caller);
  if (thread !== undefined) return JSON.stringify(["t3", thread]);
  return JSON.stringify(["opener", caller], (key, value) =>
    key === "person" || key === "ownsUnnamed" ? undefined : value,
  );
};

const error = (status: number, message: string) =>
  Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message } }, { status });

const rpcIdOf = (body: unknown): string | number | undefined => {
  const id = body && typeof body === "object" && "id" in body ? body.id : undefined;
  return typeof id === "string" || typeof id === "number" ? id : undefined;
};

const inProcHandler = (door: InProcDoor, identity: RequestIdentityValue) => (request: Request) => {
  const url = new URL(request.url);
  return door.fetch(identity)(url.pathname + url.search, request);
};

type McpServer = Awaited<ReturnType<typeof createPeaMcpServer>>;
type Session = {
  readonly principal: string;
  readonly external: RequestIdentityValue["caller"] | undefined;
  readonly externalReadOnly: boolean;
  readonly hops: Map<string | number, RequestIdentityValue>;
  readonly transport: WebStandardStreamableHTTPServerTransport;
  readonly server: McpServer;
  readonly analytics: ReturnType<typeof instrumentHostMcp> | undefined;
};

const callIdentity = (
  session: Session,
  hop: RequestIdentityValue,
  engineCallId: string | undefined,
): RequestIdentityValue => {
  if (session.external)
    return Object.freeze({
      requestId: randomUUID(),
      caller: session.external,
      readOnly: session.externalReadOnly || (hop.caller.kind !== "anonymous" && hop.readOnly),
    });
  const caller = hop.caller;
  const named =
    engineCallId && caller.kind === "pea" && caller.run
      ? Object.freeze({ ...caller, run: Object.freeze({ ...caller.run, engineCallId }) })
      : caller;
  return Object.freeze({ requestId: hop.requestId, caller: named, readOnly: hop.readOnly });
};

function createMcpDoor(
  inProc: InProcDoor,
  fallbackPort: () => number,
  routes: ReadonlySet<string>,
  telemetry: ReceiptExporter | undefined,
) {
  const sessions = new Map<string, Session>();
  const close = async (session: Session) => {
    await session.server.close();
  };
  return {
    async fetch(request: Request, identity: RequestIdentityValue): Promise<Response> {
      const publicOrigin = webRequestPublicOrigin(request, fallbackPort());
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
        const pairedMcp =
          identity.caller.kind === "external-mcp" && identity.caller.device !== undefined;
        if (!t3 && identity.caller.kind === "human" && identity.readOnly)
          return error(403, "A client session reads Pe; it cannot open an MCP session.");
        if (
          !t3 &&
          !pairedMcp &&
          identity.caller.kind !== "human" &&
          identity.caller.kind !== "anonymous"
        )
          return error(403, `A ${identity.caller.kind} caller cannot open an MCP session.`);
        const info = (body.params as { clientInfo?: { name?: unknown } }).clientInfo;
        const clientLabel =
          typeof info?.name === "string" && info.name.trim() ? info.name : "MCP client";
        const localUnpaired = identity.caller.kind === "anonymous";
        const openerDevice =
          identity.caller.kind === "human" || identity.caller.kind === "external-mcp"
            ? identity.caller.device
            : localUnpaired
              ? createHash("sha256").update(`pe:local-mcp:${clientLabel}`).digest("hex")
              : undefined;
        const external: Session["external"] = t3
          ? undefined
          : pairedMcp
            ? identity.caller
            : Object.freeze({
                kind: "external-mcp",
                context: randomUUID(),
                label: clientLabel,
                ...(openerDevice !== undefined ? { device: openerDevice } : {}),
              });
        const externalReadOnly = localUnpaired ? false : !openerDevice || identity.readOnly;
        const hops: Session["hops"] = new Map();
        let opened: Session | undefined;
        const server = await createPeaMcpServer({
          t3: identity.caller.kind === "pea",
          open: ({ requestId, engineCallId, signal }) => {
            const hop = hops.get(requestId);
            if (!opened || !hop) throw Error("This tool call arrived on no verified request.");
            const callerIdentity = callIdentity(opened, hop, engineCallId);
            return inProcessToolHost({
              handle: inProcHandler(inProc, callerIdentity),
              caller: callerIdentity.caller,
              publicBaseUrl: publicOrigin,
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
          analytics: telemetry ? instrumentHostMcp(server, telemetry, routes) : undefined,
        };
        try {
          await server.connect(transport);
        } catch (cause) {
          await server.close();
          throw cause;
        }
      }
      const live = session;
      const rpcId = rpcIdOf(body);
      if (rpcId !== undefined) {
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

export const mcpRoute = (
  inProc: InProcDoor,
  routes: ReadonlySet<string>,
  boundPort?: () => number,
) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      const telemetry = Option.getOrUndefined(yield* Effect.serviceOption(ReceiptExport));
      const server = Option.getOrUndefined(yield* Effect.serviceOption(HttpServer.HttpServer));
      const fallbackPort = () =>
        boundPort?.() ||
        (server && server.address._tag !== "UnixPathAddress" ? server.address.port : 0);
      const door = createMcpDoor(inProc, fallbackPort, routes, telemetry);
      yield* Effect.addFinalizer(() => Effect.promise(() => door.close()));
      yield* router.add(
        ...requireHostMount("GET", PE_MCP_PROTECTED_RESOURCE_PATH, "Reading").address,
        (req) => {
          const directLoopback =
            !req.headers["x-forwarded-proto"] &&
            !req.headers["x-forwarded-host"] &&
            !req.headers["x-forwarded-for"] &&
            !req.headers["tailscale-user-login"];
          const origin = requestPublicOrigin(req.headers, fallbackPort(), directLoopback);
          return Effect.succeed(
            HttpServerResponse.jsonUnsafe(
              {
                resource: `${origin}${PE_MCP_PATH}`,
                authorization_servers: [origin],
                scopes_supported: ["orchestration:read", "orchestration:operate"],
                bearer_methods_supported: ["header"],
                resource_name: "Pe.Tools",
              },
              { headers: { "cache-control": "no-store" } },
            ),
          );
        },
      );
      yield* router.add(...requireHostMount("*", PE_MCP_PATH, "Command").address, () =>
        Effect.gen(function* () {
          const identity = yield* RequestIdentity;
          return yield* HttpEffect.fromWebHandler((request) => door.fetch(request, identity));
        }),
      );
    }),
  );
