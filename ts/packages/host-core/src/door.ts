/**
 * In-process Pe HTTP door (ADR 0072, P-009).
 *
 * Reuses Effect's `HttpRouter.toWebHandler` with per-request `Context.make(RequestIdentity, id)`
 * and `@pe/host-contracts/agent/pe-api`'s `createPeClient(IN_PROC_BASE_URL, ...)`, eliminating
 * loopback `127.0.0.1` HTTP self-fetches and AsyncLocalStorage shims.
 */
import { Context, Effect, Layer, type Scope } from "effect";
import { HttpRouter } from "effect/http";
import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import { RequestIdentity, type RequestIdentityValue } from "./ports.ts";

/** Synthetic origin used exclusively for in-process `Request` dispatch (never hits the network). */
export const IN_PROC_BASE_URL = "http://pe.invalid";

export type PeInProcClient = ReturnType<typeof createPeClient>;

export interface InProcDoor {
  readonly handle: (request: Request, identity: RequestIdentityValue) => Promise<Response>;
  readonly fetch: (identity: RequestIdentityValue) => typeof globalThis.fetch;
  readonly client: (identity: RequestIdentityValue) => PeInProcClient;
  readonly dispose: () => Promise<void>;
}

export interface InProcDoorOptions {
  readonly memoMap?: Layer.MemoMap | undefined;
  readonly disableLogger?: boolean | undefined;
}

export type InProcRouterRequirement =
  | HttpRouter.HttpRouter
  | HttpRouter.Request<"Requires", any>
  | HttpRouter.Request<"GlobalRequires", any>
  | HttpRouter.Request<"Error", any>
  | HttpRouter.Request<"GlobalError", any>;

const toInProcRequest = (input: RequestInfo | URL, init?: RequestInit): Request => {
  if (input instanceof Request) {
    return init ? new Request(input, init) : input;
  }
  const url =
    input instanceof URL
      ? input.href
      : input.startsWith("/")
        ? `${IN_PROC_BASE_URL}${input}`
        : input;
  return new Request(url, init);
};

/**
 * Builds a scoped `InProcDoor` over an Effect `HttpRouter` route layer (and optional services
 * layer). Disposes the underlying web handler automatically when its `Scope` closes.
 */
export function makeInProcDoor<
  A,
  E,
  R extends InProcRouterRequirement | SA,
  SA = never,
  SE = never,
>(
  routes: Layer.Layer<A, E, R>,
  services?: Layer.Layer<SA, SE>,
  options?: InProcDoorOptions,
): Effect.Effect<InProcDoor, never, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.sync(() => {
      const appLayer = (services ? Layer.provideMerge(routes, services) : routes) as Layer.Layer<
        A | SA,
        E | SE,
        InProcRouterRequirement
      >;
      const web = HttpRouter.toWebHandler(appLayer, {
        memoMap: options?.memoMap,
        disableLogger: options?.disableLogger ?? true,
      });
      const dispatch = web.handler as (
        request: Request,
        context: Context.Context<RequestIdentity>,
      ) => Promise<Response>;
      const handle = (request: Request, identity: RequestIdentityValue): Promise<Response> =>
        dispatch(request, Context.make(RequestIdentity, identity));
      const fetchFor = (identity: RequestIdentityValue): typeof globalThis.fetch =>
        ((input: RequestInfo | URL, init?: RequestInit) =>
          handle(toInProcRequest(input, init), identity)) as typeof globalThis.fetch;
      const client = (identity: RequestIdentityValue): PeInProcClient =>
        createPeClient(IN_PROC_BASE_URL, (url, init) =>
          handle(toInProcRequest(url, init), identity),
        );
      return {
        handle,
        fetch: fetchFor,
        client,
        dispose: web.dispose,
      } satisfies InProcDoor;
    }),
    (door) => Effect.promise(() => door.dispose()),
  );
}
