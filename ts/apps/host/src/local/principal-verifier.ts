import type { IncomingMessage } from "node:http";
import {
  PrincipalVerifier,
  type PersonRole,
  type RunLifecycle,
  type Verified,
} from "@pe/host-core";
import { Effect, Layer, PubSub, Stream } from "effect";
import type { T3McpSession, T3RunLifecycleEvent } from "../control.ts";
import type { T3PluginAuthResult } from "../request-identity.ts";

/** Extended T3 MCP session shape that may carry `initiator` when T3 propagates it. */
export interface DesktopT3McpSession extends T3McpSession {
  readonly initiator?: PersonRole;
}

export interface DesktopPrincipalVerifierOptions {
  /** `T3PluginHost.authenticateRequest` when mounted as a T3 plugin. */
  readonly authenticateRequest?: (req: IncomingMessage) => Promise<T3PluginAuthResult>;
  /** `T3PluginHost.resolveMcpSession` when mounted as a T3 plugin. */
  readonly resolveMcpSession?: (bearer: string) => Promise<DesktopT3McpSession | undefined>;
  /** `T3PluginHost.onRunLifecycle` when mounted as a T3 plugin. */
  readonly onRunLifecycle?: (cb: (event: T3RunLifecycleEvent) => void) => void | (() => void);
  /** Optional lookup mapping a Web `Request` back to the raw Node `IncomingMessage`. */
  readonly rawRequestOf?: (request: Request) => IncomingMessage | undefined;
}

const BEARER = /^Bearer\s+(\S+)$/i;

function isPersonRole(value: unknown): value is PersonRole {
  return value === "owner" || value === "client" || value === "guest";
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
        const authHeader = request.headers.get("authorization");
        const bearer = authHeader?.match(BEARER)?.[1];
        if (bearer && options.resolveMcpSession) {
          // A T3 thread bearer is honored only on local loopback and never from a browser request.
          if (
            via !== "local" ||
            request.headers.has("origin") ||
            request.headers.has("sec-fetch-site")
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
          return {
            kind: "agent",
            thread: resolved.thread,
            turn: resolved.turn,
            stopRequested: resolved.stopRequested,
            ancestors: resolved.ancestors.map((a) => ({ thread: a.thread, turn: a.turn })),
            initiator: isPersonRole(resolved.initiator) ? resolved.initiator : "owner",
          };
        }

        if (!options.authenticateRequest) {
          return { kind: "absent" };
        }

        const incoming = options.rawRequestOf?.(request) ?? toIncomingMessageShim(request);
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

      const runs = Stream.fromPubSub(runsPubSub);

      return PrincipalVerifier.of({ verify, runs });
    }),
  );
}
