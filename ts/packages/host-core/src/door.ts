/**
 * In-process Pe HTTP door (ADR 0072, P-009).
 *
 * Builds an Effect `HttpRouter` route layer in the caller's `Scope`, against the caller's own live
 * services, and dispatches Web `Request`s to it through `HttpEffect.toWebHandlerWith` (the
 * machinery under `HttpRouter.toWebHandler`). Each request runs on its own fiber whose context
 * carries that request's `RequestIdentity`, so concurrent callers never see each other's identity:
 * no AsyncLocalStorage, no module state, and no loopback `127.0.0.1` HTTP. Nothing here calls
 * `globalThis.fetch`.
 *
 * Boundary: the door wraps the Pe routes only. `/pe/mcp` (`PE_MCP_PATH`) is the outer door that
 * MCP tools enter by; a tool reaches Pe through `door.client(id)`, so the door refuses that path
 * rather than let a tool call back into its own MCP session.
 */
import { Context, Effect, Layer, Scope } from "effect";
import { HttpEffect, HttpRouter, HttpServerRequest, type HttpServerResponse } from "effect/http";
import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import { PE_MCP_PATH } from "@pe/host-contracts/contracts";
import { RequestIdentity, type RequestIdentityValue } from "./ports.ts";

/** Synthetic origin for in-process dispatch. `.invalid` never resolves (RFC 6761), so a request
 *  that escaped to the network would fail rather than reach some other server. */
export const IN_PROC_BASE_URL = "http://pe.invalid";
const IN_PROC_ORIGIN = new URL(IN_PROC_BASE_URL).origin;

export type PeInProcClient = ReturnType<typeof createPeClient>;

export interface InProcDoor {
  /** Dispatches one request under `identity`. The request must address `IN_PROC_BASE_URL`. */
  readonly handle: (request: Request, identity: RequestIdentityValue) => Promise<Response>;
  /** A `fetch` bound to `identity`. Relative URLs resolve against `IN_PROC_BASE_URL`. */
  readonly fetch: (identity: RequestIdentityValue) => typeof globalThis.fetch;
  /** The typed Pe client bound to `identity`. */
  readonly client: (identity: RequestIdentityValue) => PeInProcClient;
}

/** What `HttpRouter` route layers may require of the door: the router and request-level markers. */
export type InProcRouterRequirement =
  | HttpRouter.HttpRouter
  | HttpRouter.Request<"Requires", any>
  | HttpRouter.Request<"GlobalRequires", any>
  | HttpRouter.Request<"Error", any>
  | HttpRouter.Request<"GlobalError", any>;

/** The door provides these to every handler itself. */
type PerRequest = RequestIdentity | Scope.Scope | HttpServerRequest.HttpServerRequest;

/**
 * The services the routes need from the caller: what the route layer needs to build, plus what its
 * handlers need per request, less what the door and the routes provide themselves.
 */
export type InProcDoorServices<A, R> = Exclude<
  | Exclude<R, InProcRouterRequirement>
  | HttpRouter.Request.Only<"Requires", R>
  | HttpRouter.Request.Only<"GlobalRequires", R>,
  A | PerRequest
>;

const refusedAddress = (url: URL) =>
  new TypeError(`The in-process Pe door serves ${IN_PROC_ORIGIN} only, not ${url.origin}.`);

/** Every input `fetch` accepts, as a `Request` that addresses the door (or a `TypeError`, as
 *  `fetch` rejects with). */
const toRequest = (input: RequestInfo | URL, init?: RequestInit): Request => {
  const request =
    input instanceof Request
      ? init
        ? new Request(input, init)
        : input
      : new Request(new URL(input instanceof URL ? input.href : input, IN_PROC_BASE_URL), init);
  const url = new URL(request.url);
  if (url.origin !== IN_PROC_ORIGIN) throw refusedAddress(url);
  if (url.pathname === PE_MCP_PATH || url.pathname.startsWith(`${PE_MCP_PATH}/`))
    throw new TypeError(
      `${PE_MCP_PATH} is the outer MCP door; the in-process Pe door never dispatches to it.`,
    );
  return request;
};

export interface SharedInProcDoor {
  /** In-process client/fetch door backed by the single built inner `HttpRouter`. */
  readonly door: InProcDoor;
  /** Live HTTP handler backed by that exact same single built inner `HttpRouter` (zero double-build). */
  readonly httpApp: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    unknown,
    HttpServerRequest.HttpServerRequest | RequestIdentity | Scope.Scope
  >;
}

/**
 * Builds `routes` ONCE into ONE `HttpRouter` in the current `Scope`, returning BOTH the in-process
 * `InProcDoor` and the live `httpApp` handler backed by that exact same built router so external
 * HTTP and in-process callers share ONE set of route layers, watchers, and subscriptions (P-070).
 */
export const makeSharedInProcDoor = <A, E, R>(
  routes: Layer.Layer<A, E, R>,
): Effect.Effect<SharedInProcDoor, E, Scope.Scope | InProcDoorServices<A, R>> =>
  Effect.gen(function* () {
    const ambient = Context.omit(
      Scope.Scope,
      HttpRouter.HttpRouter,
    )(yield* Effect.context<InProcDoorServices<A, R>>());
    const scope = yield* Scope.Scope;
    // `provideMerge` keeps the caller's services in the built context while building against a
    // fresh `MemoMap` + fresh `HttpRouter.layer`, so in-process routes never collide with or
    // re-register onto the outer HTTP server's `HttpRouter`.
    const app = routes.pipe(
      Layer.provideMerge(Layer.succeedContext(ambient)),
      Layer.provideMerge(HttpRouter.layer),
    ) as Layer.Layer<A | HttpRouter.HttpRouter, E>;
    const freshMemoMap = yield* Layer.makeMemoMap;
    const built = yield* Layer.buildWithMemoMap(app, freshMemoMap, scope);
    const innerEffect = Context.get(built, HttpRouter.HttpRouter).asHttpEffect();
    const dispatch = HttpEffect.toWebHandlerWith<
      A | HttpRouter.HttpRouter,
      Scope.Scope | HttpServerRequest.HttpServerRequest
    >(built)(innerEffect) as (
      request: Request,
      context: Context.Context<RequestIdentity>,
    ) => Promise<Response>;

    let open = true;
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => {
        open = false;
      }),
    );

    const handle = (request: Request, identity: RequestIdentityValue): Promise<Response> => {
      if (!open) return Promise.reject(new TypeError("The in-process Pe door is closed."));
      try {
        // Re-validate: `handle` is public, so a caller-built `Request` passes the same address check.
        return dispatch(toRequest(request), Context.make(RequestIdentity, identity));
      } catch (error) {
        return Promise.reject(error);
      }
    };
    const fetchFor =
      (identity: RequestIdentityValue) =>
      (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        try {
          return handle(toRequest(input, init), identity);
        } catch (error) {
          return Promise.reject(error);
        }
      };

    const door: InProcDoor = {
      handle,
      fetch: (identity) => fetchFor(identity) as typeof globalThis.fetch,
      client: (identity) => createPeClient(IN_PROC_BASE_URL, fetchFor(identity)),
    };

    const httpApp: SharedInProcDoor["httpApp"] = Effect.gen(function* () {
      const req = yield* HttpServerRequest.HttpServerRequest;
      const reqIdentity = yield* RequestIdentity;
      const reqScope = yield* Scope.Scope;
      const reqContext = Context.merge(
        built,
        Context.make(HttpServerRequest.HttpServerRequest, req).pipe(
          Context.add(RequestIdentity, reqIdentity),
          Context.add(Scope.Scope, reqScope),
        ),
      );
      return yield* (
        innerEffect as Effect.Effect<
          HttpServerResponse.HttpServerResponse,
          unknown,
          A | HttpRouter.HttpRouter | PerRequest
        >
      ).pipe(Effect.provideContext(reqContext));
    });

    return { door, httpApp };
  });

/**
 * Builds a door over `routes` in the current `Scope`. The routes see the caller's own service
 * instances (the door captures the current context; it never builds a second host), and a route
 * layer that fails to build fails this effect with its typed error. Closing the `Scope` releases
 * the routes; a request after that is rejected.
 */
export const makeInProcDoor = <A, E, R>(
  routes: Layer.Layer<A, E, R>,
): Effect.Effect<InProcDoor, E, Scope.Scope | InProcDoorServices<A, R>> =>
  Effect.map(makeSharedInProcDoor(routes), ({ door }) => door);
