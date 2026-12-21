import { Context, Effect, Layer, Scope } from "effect";
import { HttpEffect, HttpRouter, HttpServerRequest, type HttpServerResponse } from "effect/http";
import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import { PE_MCP_PATH } from "@pe/host-contracts/contracts";
import { RequestIdentity, type RequestIdentityValue } from "./ports.ts";

export const IN_PROC_BASE_URL = "http://pe.invalid";
const IN_PROC_ORIGIN = new URL(IN_PROC_BASE_URL).origin;

export type PeInProcClient = ReturnType<typeof createPeClient>;

export interface InProcDoor {
  readonly handle: (request: Request, identity: RequestIdentityValue) => Promise<Response>;
  readonly fetch: (identity: RequestIdentityValue) => typeof globalThis.fetch;
  readonly client: (identity: RequestIdentityValue) => PeInProcClient;
}

export type InProcRouterRequirement =
  | HttpRouter.HttpRouter
  | HttpRouter.Request<"Requires", any>
  | HttpRouter.Request<"GlobalRequires", any>
  | HttpRouter.Request<"Error", any>
  | HttpRouter.Request<"GlobalError", any>;

type PerRequest = RequestIdentity | Scope.Scope | HttpServerRequest.HttpServerRequest;

export type InProcDoorServices<A, R> = Exclude<
  | Exclude<R, InProcRouterRequirement>
  | HttpRouter.Request.Only<"Requires", R>
  | HttpRouter.Request.Only<"GlobalRequires", R>,
  A | PerRequest
>;

const refusedAddress = (url: URL) =>
  new TypeError(`The in-process Pe door serves ${IN_PROC_ORIGIN} only, not ${url.origin}.`);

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
  readonly door: InProcDoor;
  readonly httpApp: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    unknown,
    HttpServerRequest.HttpServerRequest | RequestIdentity | Scope.Scope
  >;
}

export const makeSharedInProcDoor = <A, E, R>(
  routes: Layer.Layer<A, E, R>,
): Effect.Effect<SharedInProcDoor, E, Scope.Scope | InProcDoorServices<A, R>> =>
  Effect.gen(function* () {
    const ambient = Context.omit(
      Scope.Scope,
      HttpRouter.HttpRouter,
    )(yield* Effect.context<InProcDoorServices<A, R>>());
    const scope = yield* Scope.Scope;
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

export const makeInProcDoor = <A, E, R>(
  routes: Layer.Layer<A, E, R>,
): Effect.Effect<InProcDoor, E, Scope.Scope | InProcDoorServices<A, R>> =>
  Effect.map(makeSharedInProcDoor(routes), ({ door }) => door);
