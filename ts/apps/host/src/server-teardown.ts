import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { ServerResponse, type Server } from "node:http";
import { Server as NetServer } from "node:net";
import { Effect, Layer } from "effect";

/** Host listener teardown: stop accepting, let in-flight replies flush (bounded), drop sockets. */
export const closeServerSockets = (server: Server) =>
  Effect.sync(() => {
    server.close();
    server.closeAllConnections();
  });

/**
 * Stops the listener without touching any connection. `http.Server.close()` first calls
 * `closeIdleConnections()`, which treats a connection whose reply was ended but not yet flushed as
 * idle and destroys it, so a backed-up client would lose its reply. The plain `net.Server.close()`
 * only stops accepting; established connections are left to the flush wait and `closeAllConnections`.
 */
const stopAccepting = (server: Server) => NetServer.prototype.close.call(server);

/** Longest teardown waits for replies still flushing to their clients before force-closing. */
const responseFlushTimeoutMs = 2_000;

/**
 * Resolves once every still-unwritten response has flushed or closed, or after the timeout. Returns
 * at once when nothing is pending (the common case), so teardown adds no delay. Its timer is
 * unref'd, and the listeners and timer are cleared however the wait ends, including interruption.
 */
const responsesFlushed = (pending: ReadonlySet<ServerResponse>, timeoutMs: number) =>
  Effect.callback<void>((resume) => {
    const unflushed = [...pending].filter((res) => !res.writableFinished && !res.destroyed);
    if (unflushed.length === 0) return resume(Effect.void);
    const done = new Set<ServerResponse>();
    const listeners = new Map<ServerResponse, () => void>();
    let timer: NodeJS.Timeout | undefined;
    const settle = () => {
      clearTimeout(timer);
      for (const [res, onEnd] of listeners) {
        res.off("finish", onEnd);
        res.off("close", onEnd);
      }
      listeners.clear();
    };
    for (const res of unflushed) {
      // Finish and close both fire for a normal reply; each response counts once.
      const onEnd = () => {
        done.add(res);
        if (done.size < unflushed.length) return;
        settle();
        resume(Effect.void);
      };
      listeners.set(res, onEnd);
      res.once("finish", onEnd);
      res.once("close", onEnd);
    }
    timer = setTimeout(() => {
      settle();
      resume(Effect.void);
    }, timeoutMs);
    timer.unref();
    return Effect.sync(settle);
  });

const requestStartChannel = "http.server.request.start";
const isRequestStart = (
  message: unknown,
): message is { readonly server: unknown; readonly response: ServerResponse } =>
  typeof message === "object" &&
  message !== null &&
  "server" in message &&
  "response" in message &&
  message.response instanceof ServerResponse;

/**
 * Closes the listener and every socket the moment `HttpServer.serve` detaches its handler, BEFORE
 * the route graph's own finalizers run. `HttpRouter.serve` builds its app layer, then attaches the
 * handler, and scope finalizers run in reverse: handler detach, then this, then the routes. Once the
 * handler is detached the platform answers `503 "service unavailable"` on the still-listening
 * socket, and a route finalizer can take seconds (the T3 sidecar stop waits up to 18s). Without
 * this a host that dies at startup keeps answering 503 to browsers and traps a peer launch's
 * port wait (0.7.41 post-MSI repro).
 *
 * `/admin/shutdown` must still reach its client. serve's own finalizer lets the in-flight handler
 * complete, but a small JSON reply calls `res.end()` without awaiting the socket flush, so a
 * backed-up client would see the connection destroyed first. Teardown therefore stops accepting
 * immediately ({@link stopAccepting}, which leaves connections alone), waits (bounded) for replies
 * still flushing, then drops every socket.
 *
 * The response tracker is a `diagnostics_channel` subscription, not a `request` listener. Node
 * publishes `http.server.request.start` from its HTTP parser for every dispatch path (`request`,
 * `checkContinue`, `checkExpectation`), so an `Expect: 100-continue` upload is tracked too, and
 * subscribing attaches nothing to the server's `EventEmitter`. That matters because the platform's
 * startup `503 "service unavailable"` listener stays silent while more than one `request` listener
 * is attached, which would leave requests arriving during startup unanswered. The subscription only
 * records the response, never writes to it, and is removed first thing in teardown.
 */
export const socketsClosedAfter =
  (server: Server) =>
  <A, E, R>(routes: Layer.Layer<A, E, R>) =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const pending = new Set<ServerResponse>();
        const onRequestStart = (message: unknown) => {
          if (!isRequestStart(message) || message.server !== server) return;
          const res = message.response;
          pending.add(res);
          const forget = () => pending.delete(res);
          res.once("finish", forget);
          res.once("close", forget);
        };
        subscribe(requestStartChannel, onRequestStart);
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            unsubscribe(requestStartChannel, onRequestStart);
            yield* Effect.sync(() => stopAccepting(server));
            yield* responsesFlushed(pending, responseFlushTimeoutMs);
            yield* closeServerSockets(server);
          }),
        );
      }),
    ).pipe(Layer.provideMerge(routes));
