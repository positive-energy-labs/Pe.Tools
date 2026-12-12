import { BridgeWireRoutes } from "@pe/host-contracts/pe-revit-contract";
import {
  RevitTransport,
  TransportLost,
  type RevitRoster,
  type RevitSessionRef,
  type WireRequest,
} from "@pe/host-core";
import { type Duration, Effect, Layer, PubSub, Ref, Stream } from "effect";
import { Sse } from "effect/encoding";
import { hostOwnership } from "../host-ownership.ts";
import { SdkBridgeDiscovery, type SdkBridgeSession } from "../sdk-bridge-discovery.ts";

export interface DesktopRevitTransportOptions {
  /** Override discovery polling interval (default 5 seconds). */
  readonly pollInterval?: Duration.Input;
  /** Override HTTP exchange timeout (default 7 seconds). */
  readonly exchangeTimeout?: Duration.Input;
  /** Override SSE silence timeout (default 25 seconds). */
  readonly eventsSilenceTimeout?: Duration.Input;
  /** Override fetch implementation (defaults to global `fetch`). */
  readonly fetchImpl?: typeof fetch;
}

const NOT_SENT_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH"]);

function classifySent(error: unknown): "not-sent" | "uncertain" {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && typeof current === "object" && current !== null; depth++) {
    const rec = current as { readonly code?: unknown; readonly cause?: unknown };
    if (typeof rec.code === "string" && NOT_SENT_CODES.has(rec.code)) return "not-sent";
    current = rec.cause;
  }
  return "uncertain";
}

function toSessionRef(endpoint: SdkBridgeSession): RevitSessionRef {
  return {
    sessionId: endpoint.sessionId,
    process: {
      id: endpoint.processId,
      startUtcUnixMs: endpoint.processStartUtcUnixMs,
      instanceId: endpoint.instanceId,
    },
    year: endpoint.year,
    sdkSessionId: endpoint.sdkSessionId,
    buildStamp: endpoint.buildStamp ?? null,
    selector: {
      lane: hostOwnership.lane,
      serviceName: hostOwnership.serviceName,
      sourceRoot: hostOwnership.sourceRoot,
      installedRoot: hostOwnership.installedRoot,
    },
  };
}

function rosterSignature(roster: RevitRoster): string {
  return JSON.stringify(roster);
}

/**
 * Scoped desktop `RevitTransport` Layer wrapping `SdkBridgeDiscovery` and the loopback HTTP/SSE wire.
 * Endpoint ports and private tokens remain strictly inside the adapter closure.
 * `exchange` never queues and never retries so `POST /op/:id/cancel` runs concurrently with `POST /op/run`.
 */
export function desktopRevitTransportLayer(
  options: DesktopRevitTransportOptions = {},
): Layer.Layer<RevitTransport> {
  return Layer.effect(
    RevitTransport,
    Effect.gen(function* () {
      const discover = yield* SdkBridgeDiscovery;
      const pollInterval = options.pollInterval ?? "5 seconds";
      const exchangeTimeout = options.exchangeTimeout ?? "7 seconds";
      const eventsSilenceTimeout = options.eventsSilenceTimeout ?? "25 seconds";
      const fetchImpl = options.fetchImpl ?? fetch;

      // Private per-instance endpoint registry (port + token never leave this closure).
      const endpoints = new Map<string, SdkBridgeSession>();
      const currentRoster = yield* Ref.make<RevitRoster>({ sessions: [], complete: false });
      const rosterPubSub = yield* PubSub.sliding<RevitRoster>(16);
      let lastSignature = rosterSignature({ sessions: [], complete: false });

      const pollOnce = Effect.gen(function* () {
        const result = yield* Effect.result(discover);
        if (result._tag !== "Success") return;
        const { sessions, unreadable, complete } = result.success;
        const found = new Map(sessions.map((ep) => [ep.sessionId, ep]));

        for (const id of [...endpoints.keys()]) {
          const next = found.get(id);
          if (!next && (!complete || unreadable.has(id))) continue;
          if (!next) endpoints.delete(id);
          else endpoints.set(id, next);
        }
        for (const [id, ep] of found) {
          endpoints.set(id, ep);
        }

        const nextRoster: RevitRoster = {
          sessions: [...endpoints.values()]
            .map(toSessionRef)
            .sort((a, b) => a.sessionId.localeCompare(b.sessionId)),
          complete: complete && unreadable.size === 0,
        };
        const sig = rosterSignature(nextRoster);
        if (sig !== lastSignature) {
          lastSignature = sig;
          yield* Ref.set(currentRoster, nextRoster);
          yield* PubSub.publish(rosterPubSub, nextRoster);
        }
      });

      yield* pollOnce;
      yield* Effect.forever(Effect.sleep(pollInterval).pipe(Effect.andThen(pollOnce))).pipe(
        Effect.forkScoped,
      );

      const roster: Stream.Stream<RevitRoster> = Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(rosterPubSub);
          const initial = yield* Ref.get(currentRoster);
          const updates = Stream.fromSubscription(subscription);
          return Stream.concat(Stream.make(initial), updates);
        }),
      );

      const exchange = Effect.fn("DesktopRevitTransport.exchange")(function* (
        sessionId: string,
        request: WireRequest,
      ): Effect.fn.Return<{ readonly status: number; readonly body: Uint8Array }, TransportLost> {
        const endpoint = endpoints.get(sessionId);
        if (!endpoint || !request.path.startsWith("/")) {
          return yield* new TransportLost({ sessionId, sent: "not-sent" });
        }
        return yield* Effect.tryPromise({
          try: async (signal) => {
            const response = await fetchImpl(`http://127.0.0.1:${endpoint.port}${request.path}`, {
              method: request.method,
              body: request.body,
              redirect: "error",
              headers: {
                [BridgeWireRoutes.TokenHeader]: endpoint.token,
                ...(request.body !== undefined ? { "Content-Type": "application/json" } : {}),
              },
              signal,
            });
            const body = new Uint8Array(await response.arrayBuffer());
            return { status: response.status, body };
          },
          catch: (cause) =>
            new TransportLost({
              sessionId,
              sent: classifySent(cause),
              cause,
            }),
        }).pipe(
          Effect.timeout(exchangeTimeout),
          Effect.catchTag("TimeoutError", (cause) =>
            Effect.fail(new TransportLost({ sessionId, sent: "uncertain", cause })),
          ),
        );
      });

      const events = (sessionId: string, path: string): Stream.Stream<string, TransportLost> =>
        Stream.unwrap(
          Effect.gen(function* () {
            const endpoint = endpoints.get(sessionId);
            if (!endpoint || !path.startsWith("/")) {
              return yield* new TransportLost({ sessionId, sent: "not-sent" });
            }
            const controller = yield* Effect.acquireRelease(
              Effect.sync(() => new AbortController()),
              (c) => Effect.sync(() => c.abort()),
            );
            const response = yield* Effect.tryPromise({
              try: (signal) =>
                fetchImpl(`http://127.0.0.1:${endpoint.port}${path}`, {
                  method: "GET",
                  redirect: "error",
                  headers: { [BridgeWireRoutes.TokenHeader]: endpoint.token },
                  signal: AbortSignal.any([signal, controller.signal]),
                }),
              catch: (cause) =>
                new TransportLost({
                  sessionId,
                  sent: classifySent(cause),
                  cause,
                }),
            }).pipe(
              Effect.timeout("7 seconds"),
              Effect.catchTag("TimeoutError", (cause) =>
                Effect.fail(new TransportLost({ sessionId, sent: "uncertain", cause })),
              ),
            );
            const body = response.body;
            if (
              !response.ok ||
              !body ||
              !response.headers.get("content-type")?.startsWith("text/event-stream")
            ) {
              return yield* new TransportLost({
                sessionId,
                sent: "uncertain",
                cause: `Expected text/event-stream, got HTTP ${response.status}`,
              });
            }
            const decoded = Stream.fromReadableStream({
              evaluate: () => body,
              onError: (cause) => new TransportLost({ sessionId, sent: "uncertain", cause }),
            }).pipe(
              Stream.timeout(eventsSilenceTimeout),
              Stream.decodeText(),
              Stream.pipeThroughChannel(Sse.decode()),
              Stream.map((event) => event.data),
              Stream.catch((cause) =>
                cause instanceof TransportLost
                  ? Stream.fail(cause)
                  : Stream.fail(new TransportLost({ sessionId, sent: "uncertain", cause })),
              ),
            );
            // A clean SSE stream end is also a transport loss (ADR 0072).
            return Stream.concat(
              decoded,
              Stream.fail(new TransportLost({ sessionId, sent: "uncertain" })),
            );
          }),
        );

      return RevitTransport.of({ roster, exchange, events });
    }),
  );
}
