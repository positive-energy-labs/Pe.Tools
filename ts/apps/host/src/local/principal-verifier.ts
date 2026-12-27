import type { IncomingMessage } from "node:http";
import { pairingIdSchema } from "@pe/host-contracts/agent";
import {
  PrincipalVerifier,
  type PersonRole,
  type RunLifecycle,
  type Verified,
} from "@pe/host-core";
import { Effect, Layer, PubSub, Stream } from "effect";
import {
  isDirectLoopback,
  type T3McpSession,
  type T3PluginAuthResult,
  type T3PluginMcpClientAuthResult,
  type T3RunLifecycleEvent,
} from "./plugin-types.ts";

export interface DesktopPrincipalVerifierOptions {
  readonly port?: number | (() => number);
  readonly authenticateRequest?: (req: IncomingMessage) => Promise<T3PluginAuthResult>;
  readonly authenticateMcpClient?: (req: IncomingMessage) => Promise<T3PluginMcpClientAuthResult>;
  readonly resolveMcpSession?: (bearer: string) => Promise<T3McpSession | undefined>;
  readonly onRunLifecycle?: (cb: (event: T3RunLifecycleEvent) => void) => void | (() => void);
  readonly rawRequestOf?: (request: Request) => IncomingMessage | undefined;
}

const BEARER = /^Bearer\s+(\S+)$/i;
const isMcpPathname = (pathname: string) =>
  pathname === "/pe/mcp" || pathname.startsWith("/pe/mcp/");

function isPersonRole(value: unknown): value is PersonRole {
  return value === "owner" || value === "client" || value === "guest";
}

function headersFromRequest(
  request: Request,
  raw: IncomingMessage | undefined,
): Record<string, string | undefined> {
  const headers: Record<string, string | undefined> = {};
  request.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  if (raw) {
    for (const [key, value] of Object.entries(raw.headers)) {
      if (value === undefined) continue;
      headers[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
    }
  }
  return headers;
}

function toIncomingMessageShim(request: Request): IncomingMessage {
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  const url = new URL(request.url);
  return {
    method: request.method,
    url: `${url.pathname}${url.search}`,
    headers,
  } as unknown as IncomingMessage;
}

export function desktopPrincipalVerifierLayer(
  options: DesktopPrincipalVerifierOptions = {},
): Layer.Layer<PrincipalVerifier> {
  return Layer.effect(
    PrincipalVerifier,
    Effect.gen(function* () {
      const runsPubSub = yield* PubSub.sliding<RunLifecycle>(256);

      if (options.onRunLifecycle) {
        let active = true;
        const cleanup = options.onRunLifecycle((event) => {
          if (!active) return;
          const lifecycle: RunLifecycle =
            event.type === "stop-requested"
              ? { type: "stop-requested", thread: event.thread, turn: event.turn }
              : {
                  type: "ended",
                  reason: event.reason,
                  thread: event.thread,
                  turn: event.turn,
                };
          PubSub.publishUnsafe(runsPubSub, lifecycle);
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            active = false;
            if (typeof cleanup === "function") cleanup();
          }),
        );
      }

      const verify = Effect.fn("DesktopPrincipalVerifier.verify")(function* (
        request: Request,
        via: "local" | "tailnet" | "lan" | "remote",
      ): Effect.fn.Return<Verified> {
        const raw = options.rawRequestOf?.(request);
        const wireHeaders = headersFromRequest(request, raw);
        const bearer = wireHeaders.authorization?.match(BEARER)?.[1];
        if (bearer && (options.resolveMcpSession || options.authenticateMcpClient)) {
          if (wireHeaders.origin !== undefined || wireHeaders["sec-fetch-site"] !== undefined) {
            return { kind: "rejected" };
          }
          const pathname = new URL(request.url).pathname;
          const boundPort = typeof options.port === "function" ? options.port() : options.port;
          const peerAddress = raw
            ? raw.socket?.remoteAddress
            : via === "local"
              ? "127.0.0.1"
              : undefined;
          const directLoopback =
            via === "local" &&
            boundPort !== undefined &&
            Number.isInteger(boundPort) &&
            boundPort > 0 &&
            isDirectLoopback(wireHeaders, peerAddress, boundPort);

          if (directLoopback && options.resolveMcpSession) {
            const session = yield* Effect.tryPromise({
              try: () => options.resolveMcpSession!(bearer),
              catch: () => "outage" as const,
            }).pipe(Effect.result);
            if (session._tag === "Success" && session.success) {
              const resolved = session.success;
              if (!isPersonRole(resolved.initiatingRole)) {
                return { kind: "rejected" };
              }
              return {
                kind: "agent",
                thread: resolved.thread,
                turn: resolved.turn,
                stopRequested: resolved.stopRequested,
                ancestors: resolved.ancestors.map((a) => ({ thread: a.thread, turn: a.turn })),
                initiator: resolved.initiatingRole,
              };
            }
          }

          if (isMcpPathname(pathname) && options.authenticateMcpClient) {
            const incoming = raw ?? toIncomingMessageShim(request);
            const mcpAuth = yield* Effect.tryPromise({
              try: () => options.authenticateMcpClient!(incoming),
              catch: () => ({ kind: "rejected" }) as const,
            }).pipe(Effect.orElseSucceed(() => ({ kind: "rejected" }) as const));
            if (mcpAuth.kind === "authenticated") {
              const device = pairingIdSchema.safeParse(mcpAuth.pairingId).data;
              if (!device) return { kind: "rejected" };
              return {
                kind: "mcp-client",
                label: mcpAuth.label,
                readOnly: mcpAuth.access === "read-only",
                device,
              };
            }
          }

          if (!directLoopback) {
            if (!isMcpPathname(pathname) || !options.authenticateMcpClient) {
              return { kind: "rejected", reason: "local-only" };
            }
            if (options.resolveMcpSession) {
              const threadSession = yield* Effect.tryPromise({
                try: () => options.resolveMcpSession!(bearer),
                catch: () => undefined,
              }).pipe(Effect.orElseSucceed(() => undefined));
              if (threadSession) return { kind: "rejected", reason: "local-only" };
            }
          }
          return { kind: "rejected" };
        }

        if (!options.authenticateRequest) {
          return { kind: "absent" };
        }

        const incoming = raw ?? toIncomingMessageShim(request);
        const auth = yield* Effect.tryPromise({
          try: () => options.authenticateRequest!(incoming),
          catch: () => ({ kind: "rejected" }) as const,
        }).pipe(Effect.orElseSucceed(() => ({ kind: "rejected" }) as const));

        if (auth.kind === "absent") return { kind: "absent" };
        if (auth.kind !== "authenticated") return { kind: "rejected" };
        const dpop = auth.sessionKind === "dpop-access-token";
        const device = dpop ? pairingIdSchema.safeParse(auth.pairingId).data : undefined;
        if (dpop && !device && auth.role === "owner") return { kind: "rejected" };
        return {
          kind: "person",
          role: auth.role,
          ...(device ? { device } : {}),
          ...(auth.sessionKind ? { login: `${auth.role}:${auth.sessionKind}` } : {}),
        };
      });

      return PrincipalVerifier.of({ verify, runs: Stream.fromPubSub(runsPubSub) });
    }),
  );
}
