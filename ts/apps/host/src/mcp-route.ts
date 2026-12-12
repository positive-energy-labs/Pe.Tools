import { reveal, type Secret } from "@pe/host-contracts/credential-read";
import { requireHostMount } from "./command-registry.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { Effect, Option } from "effect";
import { HttpEffect, HttpRouter } from "effect/http";
import {
  createPeaMcpServer,
  SUPPORTED_PROTOCOL_VERSIONS,
  WebStandardStreamableHTTPServerTransport,
} from "@pe/mcps/server";
import { invocationContext, type InvocationContext } from "@pe/runtime/context";
import { HOST_CONTEXT_HEADER, PE_MCP_PATH } from "@pe/host-contracts/contracts";
import { callerOf, mintContext, retireContext } from "./control.ts";
import { ReceiptExport, type ReceiptExporter } from "./receipt-export.ts";
import { instrumentHostMcp } from "./mcp-analytics.ts";

// Every version the SDK negotiates: T3's engines connect here over HTTP with their own version
// (Codex's is older than the SDK's latest), and the SDK answers each in the version it agreed.
const supported = (version: unknown) =>
  typeof version === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(version);
// A T3 thread keeps one session across its turns (both owner and read-only client turns);
// each hop carries its own immutable per-hop InvocationContext (never mutating shared state).
const t3ThreadOf = (caller: InvocationContext["caller"]): string | undefined => {
  if (caller?.kind === "pea") return caller.thread;
  if (
    caller?.kind === "external-mcp" &&
    caller.label === "t3-client" &&
    caller.context.startsWith("t3:client:")
  ) {
    return caller.context.slice("t3:client:".length).split(":", 1)[0];
  }
  return undefined;
};
const principalKey = (context: InvocationContext) => {
  const t3Thread = t3ThreadOf(context.caller);
  return JSON.stringify(
    context.device
      ? ["device", context.device]
      : t3Thread
        ? ["t3", t3Thread]
        : [context.principal, context.caller ?? { kind: "anonymous" }],
  );
};
const error = (status: number, message: string) =>
  Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message } }, { status });

function createMcpDoor(
  hostBaseUrl: () => string,
  makeServer = createPeaMcpServer,
  telemetry?: ReceiptExporter,
) {
  type Session = {
    principal: string;
    /** Immutable baseline context for this MCP session (never mutated across hops). */
    baseContext: InvocationContext;
    /** Per-hop immutable InvocationContext store for concurrent/overlapping requests. */
    hopContext: AsyncLocalStorage<InvocationContext>;
    transport: WebStandardStreamableHTTPServerTransport;
    server: Awaited<ReturnType<typeof makeServer>>;
    mintedToken?: Secret;
    analytics: ReturnType<typeof instrumentHostMcp>;
  };
  const sessions = new Map<string, Session>();
  return {
    async fetch(request: Request): Promise<Response> {
      const caller = invocationContext();
      if (!caller?.principal) return error(403, "A verified request identity is required.");
      const protocol = request.headers.get("mcp-protocol-version");
      if (protocol !== null && !supported(protocol))
        return error(400, "Unsupported MCP protocol version.");
      const id = request.headers.get("mcp-session-id");
      let session = id ? sessions.get(id) : undefined;
      if (id && !session) return error(404, "Unknown MCP session.");
      if (session && session.principal !== principalKey(caller))
        return error(403, "MCP session is bound to a different principal or caller context.");
      if (request.method === "GET")
        return new Response(null, { status: 405, headers: { allow: "POST, DELETE" } });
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
        // T3's thread bearer already named Pea or read-only t3-client (request-identity.ts); Pe
        // mints nothing extra for it. Only a caller without one becomes an external MCP client.
        const t3 = t3ThreadOf(caller.caller) !== undefined;
        const info = (body.params as { clientInfo?: { name?: unknown } }).clientInfo;
        const mintedToken = t3
          ? undefined
          : mintContext({
              kind: "external-mcp",
              label: typeof info?.name === "string" ? info.name : "MCP client",
              ...(caller.device ? { device: caller.device } : {}),
            });
        const headers: Record<string, string> = mintedToken
          ? { ...caller.headers, [HOST_CONTEXT_HEADER]: reveal(mintedToken) }
          : { ...caller.headers };
        // This is a host-to-host context, not a browser bearer. Terminal human tokens have no MCP audience.
        delete headers.origin;
        const identity = t3 ? { caller: caller.caller! } : callerOf(caller.principal, headers);
        if ("refusal" in identity) {
          if (mintedToken) retireContext(mintedToken);
          return error(403, identity.refusal.detail);
        }
        const admissions: InvocationContext["admissions"] = new Map();
        const running: InvocationContext["running"] = new Map();
        const baseContext: InvocationContext = Object.freeze({
          hostBaseUrl: hostBaseUrl(),
          principal: caller.principal,
          caller: identity.caller,
          headers: Object.freeze({ ...headers }),
          admissions,
          running,
        });
        const hopContext = new AsyncLocalStorage<InvocationContext>();
        const currentHop = () => hopContext.getStore() ?? baseContext;
        // Read-only getter view over the current hop's immutable context: `{ ...context }` in
        // `@pe/mcps` and `context.caller` in analytics both read THIS hop without shared mutation.
        const sessionContext = Object.defineProperties({} as InvocationContext, {
          hostBaseUrl: { enumerable: true, get: () => currentHop().hostBaseUrl },
          principal: { enumerable: true, get: () => currentHop().principal },
          caller: { enumerable: true, get: () => currentHop().caller },
          headers: { enumerable: true, get: () => currentHop().headers },
          device: { enumerable: true, get: () => currentHop().device },
          admissions: { enumerable: true, value: admissions },
          running: { enumerable: true, value: running },
        });
        let server: Awaited<ReturnType<typeof makeServer>>;
        try {
          server = await hopContext.run(baseContext, () => makeServer(sessionContext));
        } catch (cause) {
          if (mintedToken) retireContext(mintedToken);
          throw cause;
        }
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: randomUUID,
          enableJsonResponse: true,
          onsessioninitialized: (id) => {
            sessions.set(id, session!);
          },
          onsessionclosed: (id) => {
            if (mintedToken) retireContext(mintedToken);
            sessions.delete(id);
          },
        });
        session = {
          principal: principalKey(caller),
          baseContext,
          hopContext,
          transport,
          server,
          mintedToken,
          analytics: telemetry
            ? instrumentHostMcp(server, telemetry, sessionContext)
            : { run: (work) => work() },
        };
        try {
          await server.connect(transport);
        } catch (cause) {
          if (mintedToken) retireContext(mintedToken);
          await server.close();
          throw cause;
        }
      }
      // HTTP disconnect does not cancel admitted work. The SDK owns protocol cancellation;
      // the session retains its admission context until explicit DELETE or host retirement.
      // Build an immutable per-hop context so concurrent/overlapping turns never clobber one another.
      const perHopContext: InvocationContext =
        t3ThreadOf(caller.caller) !== undefined
          ? Object.freeze({
              ...session.baseContext,
              hostBaseUrl: hostBaseUrl(),
              principal: caller.principal,
              caller: caller.caller!,
              headers: Object.freeze({ ...caller.headers }),
            })
          : caller.device && session.baseContext.headers
            ? Object.freeze({
                ...session.baseContext,
                hostBaseUrl: hostBaseUrl(),
                headers: Object.freeze(
                  Object.fromEntries(
                    Object.entries({
                      ...caller.headers,
                      ...(session.baseContext.headers[HOST_CONTEXT_HEADER]
                        ? {
                            [HOST_CONTEXT_HEADER]: session.baseContext.headers[HOST_CONTEXT_HEADER],
                          }
                        : {}),
                    }).filter(([key]) => key !== "origin"),
                  ),
                ),
              })
            : session.baseContext;
      const response = await session.hopContext.run(perHopContext, () =>
        session!.analytics.run(() =>
          session!.transport.handleRequest(request, { parsedBody: body }),
        ),
      );
      if (!session.transport.sessionId) {
        if (session.mintedToken) retireContext(session.mintedToken);
        await session.server.close();
      }
      return response;
    },
    async close() {
      await Promise.all(
        [...sessions.values()].map(async (session) => {
          if (session.mintedToken) retireContext(session.mintedToken);
          await session.server.close();
        }),
      );
      sessions.clear();
    },
  };
}

export const mcpRoute = (base: () => string, telemetry?: ReceiptExporter) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      const door = createMcpDoor(
        base,
        undefined,
        telemetry ?? Option.getOrUndefined(yield* Effect.serviceOption(ReceiptExport)),
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => door.close()));
      const handle = HttpEffect.fromWebHandler((request) => door.fetch(request));
      yield* router.add(...requireHostMount("*", PE_MCP_PATH, "Command").address, handle);
    }),
  );
