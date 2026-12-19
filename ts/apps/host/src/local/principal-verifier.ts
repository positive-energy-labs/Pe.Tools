import type { IncomingMessage } from "node:http";
import { PE_MCP_PATH } from "@pe/host-contracts/contracts";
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
  type T3RunLifecycleEvent,
} from "./plugin-types.ts";

export interface DesktopPrincipalVerifierOptions {
  /** Bound loopback port of this host; required for direct-loopback T3 bearer admission. */
  readonly port?: number | (() => number);
  /** `T3PluginHost.authenticateRequest` when mounted as a T3 plugin. */
  readonly authenticateRequest?: (req: IncomingMessage) => Promise<T3PluginAuthResult>;
  /** `T3PluginHost.resolveMcpSession` when mounted as a T3 plugin. */
  readonly resolveMcpSession?: (bearer: string) => Promise<T3McpSession | undefined>;
  /** `T3PluginHost.onRunLifecycle` when mounted as a T3 plugin. */
  readonly onRunLifecycle?: (cb: (event: T3RunLifecycleEvent) => void) => void | (() => void);
  /** Optional lookup mapping a Web `Request` back to the raw Node `IncomingMessage`. */
  readonly rawRequestOf?: (request: Request) => IncomingMessage | undefined;
}

const BEARER = /^Bearer\s+(\S+)$/i;

function isPersonRole(value: unknown): value is PersonRole {
  return value === "owner" || value === "client" || value === "guest";
}

const isId = (value: unknown) => typeof value === "string" && value.trim().length > 0;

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

/**
 * Scoped desktop `PrincipalVerifier` Layer wrapping T3's `authenticateRequest`, `resolveMcpSession`,
 * and `onRunLifecycle`. Never fails: any auth outage resolves to `{ kind: "rejected" }`.
 */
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
        if (bearer && options.resolveMcpSession) {
          const boundPort = typeof options.port === "function" ? options.port() : options.port;
          const peerAddress = raw
            ? raw.socket?.remoteAddress
            : via === "local"
              ? "127.0.0.1"
              : undefined;
          // A T3 thread bearer is honored only on direct loopback (no proxy/forwarding headers,
          // exact `127.0.0.1:<port>` Host) and never from a browser request.
          if (
            via !== "local" ||
            boundPort === undefined ||
            !Number.isInteger(boundPort) ||
            boundPort <= 0 ||
            !isDirectLoopback(wireHeaders, peerAddress, boundPort) ||
            wireHeaders.origin !== undefined ||
            wireHeaders["sec-fetch-site"] !== undefined
          ) {
            return { kind: "rejected" };
          }
          const session = yield* Effect.tryPromise({
            try: () => options.resolveMcpSession!(bearer),
            catch: () => "outage" as const,
          }).pipe(Effect.result);
          if (session._tag === "Failure" || !session.success) {
            return { kind: "rejected" };
          }
          const resolved = session.success;
          if (
            !isPersonRole(resolved.initiatingRole) ||
            !isId(resolved.thread) ||
            (resolved.turn !== null && !isId(resolved.turn)) ||
            typeof resolved.stopRequested !== "boolean" ||
            !Array.isArray(resolved.ancestors) ||
            !resolved.ancestors.every((a) => isId(a?.thread) && isId(a?.turn))
          ) {
            return { kind: "rejected" };
          }
          // A bearer can also reach ordinary HTTP routes. Only a provider MCP POST can
          // carry p3's per-call attestation beyond the desktop verifier.
          const attested =
            request.method === "POST" &&
            new URL(request.url).pathname === PE_MCP_PATH &&
            resolved.initiatingLocalOwner === true &&
            resolved.initiatingRole === "owner" &&
            resolved.turn !== null &&
            resolved.stopRequested === false;
          return {
            kind: "agent",
            thread: resolved.thread,
            turn: resolved.turn,
            stopRequested: resolved.stopRequested,
            ancestors: resolved.ancestors.map((a) => ({ thread: a.thread, turn: a.turn })),
            initiator: resolved.initiatingRole,
            ...(attested ? { initiatingLocalOwner: true as const } : {}),
          };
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
        if (auth.kind === "rejected") return { kind: "rejected" };
        return {
          kind: "person",
          role: auth.role,
          ...(auth.sessionKind ? { login: `${auth.role}:${auth.sessionKind}` } : {}),
        };
      });

      return PrincipalVerifier.of({ verify, runs: Stream.fromPubSub(runsPubSub) });
    }),
  );
}
