import { NodeHttpServerRequest } from "@effect/platform-node";
import {
  receiptReasonCodeSchema,
  type AdmissionRefusalCode,
  type Caller,
  type ReceiptFact,
} from "@pe/host-contracts/agent";
import {
  HOST_CONTEXT_HEADER,
  HOST_ENGINE_CALL_HEADER,
  HOST_RUNTIME_SERVICE_HEADER,
  HOST_RUNTIME_SERVICE_QUERY,
  PE_MCP_PATH,
} from "@pe/host-contracts/contracts";
import { authorizeShutdownFor } from "@pe/host-contracts/node/service-credentials";
import { Refused } from "@pe/host-internal/refused";
import { RequestIdentity, admittedRequestIdentity } from "@pe/host-internal/request-identity";
import { matchPeRoute } from "@pe/product-catalog/catalog";
import { withInvocationContext, type RequestPrincipal } from "@pe/runtime/context";
import { Deferred, Effect, Exit, Option } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { nativeReadResolveEndpoint } from "../../../packages/host-contracts/src/agent/native-read-endpoint.ts";
import { browserFetch } from "./browser-fetch.ts";
import {
  admitRequest,
  browserContextHeaders,
  callerOf,
  mintBrowserContext,
  OPAQUE_ORIGIN,
  PAGE_LOAD_HEADER,
  PAGE_LOAD_QUERY,
  REFUSAL_HEADER,
  type RoutePermission,
} from "./control.ts";
import { HostLifecycle } from "./host-lifecycle.ts";
import { hostOwnership } from "./host-ownership.ts";
import { loadOffItsPage, opaqueAdmitted, pageCors, pagePreflight } from "./page-identity.ts";
import { normalizePePath, signInLocation } from "./pe-path.ts";
import { recordHostFact, type ReceiptExporter } from "./receipt-export.ts";
import { ResourceConnectionOwner } from "./request-services.ts";
import { readSessionScope } from "./sdk-session.ts";

/**
 * T3's verdict on a request's own T3 credential (`T3PluginHost.authenticateRequest`). `rejected`
 * is a credential T3 refused and is never read as `absent`, the local person on the loopback.
 * Roles: `owner` (desktop bootstrap or administrative pairing), `client` (any other pairing:
 * read-only on Pe), `guest` (Guest Share: refused everywhere on Pe). Pea is not a browser role:
 * it is a T3 thread bearer at `/pe/mcp`, resolved by `resolvePeaBearer`.
 */
export type T3PluginAuthResult =
  | { readonly kind: "absent" }
  | { readonly kind: "rejected" }
  | {
      readonly kind: "authenticated";
      readonly role: "owner" | "client" | "guest";
      readonly sessionKind?: string;
    };

export type IdentityResult =
  | {
      readonly principal: RequestPrincipal;
      readonly headers: Readonly<Record<string, string>>;
      /** Minted from the transport and `x-pe-context`; never from a body or page header. */
      readonly caller: Caller;
      readonly setCookie?: string;
      /** Retires a per-hop pinned Pea context token once this request finishes. */
      readonly retireHop?: () => void;
    }
  | {
      readonly refusal: { readonly code: AdmissionRefusalCode; readonly detail: string };
      readonly status?: 401 | 403;
      /** The local person's own page load with a stale T3 session: re-enter through sign-in. */
      readonly signIn?: true;
    };

export interface IdentityOptions {
  /** Delegated server authentication from `T3PluginHost.authenticateRequest`, when mounted as a plugin. */
  readonly authenticateRequest?: (req: IncomingMessage) => Promise<T3PluginAuthResult>;
  /**
   * A T3 per-thread bearer as the caller of its pinned/live turn (`T3PluginHost.resolveMcpSession`),
   * `"guest"` when the turn was initiated by a Guest Share visitor, or undefined when T3 does not
   * know it. Absent when no T3 server is in front of this host.
   */
  readonly resolvePeaBearer?: (bearer: string) => Promise<
    | {
        readonly caller: Caller;
        readonly hopContext?: string;
        readonly retireHop?: () => void;
      }
    | "guest"
    | undefined
  >;
  /** Where refusals are counted; the host's own receipt export when absent. */
  readonly telemetry?: ReceiptExporter;
  readonly webBuild?: string;
  readonly port: () => number;
  /** The recorded checkout frontend origin, if one has settled. */
  readonly frontendOrigin: string | undefined;
}

const isLoopbackPeer = (peerAddress: string | undefined) =>
  peerAddress !== undefined && ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(peerAddress);

/** Any header a proxy, tunnel or Tailscale Serve adds: such a request is never the local person. */
const FORWARDING_HEADERS = new Set(["forwarded", "via", "x-real-ip"]);
const FORWARDING_PREFIXES = ["x-forwarded-", "tailscale-user-"];

const hasForwardingHeaders = (headers: Readonly<Record<string, string | undefined>>) =>
  Object.entries(headers).some(([key, value]) => {
    const name = key.toLowerCase();
    return (
      value !== undefined &&
      (FORWARDING_HEADERS.has(name) || FORWARDING_PREFIXES.some((p) => name.startsWith(p)))
    );
  });

/**
 * The one local-person predicate (Pe's sign-in door and every role check): a loopback peer, no
 * forwarding header, and Host exactly `127.0.0.1:<port>`. A rebinding name or `localhost` is not it.
 */
export const isDirectLoopback = (
  headers: Readonly<Record<string, string | undefined>>,
  peerAddress: string | undefined,
  port: number,
) =>
  isLoopbackPeer(peerAddress) &&
  !hasForwardingHeaders(headers) &&
  headers.host?.trim().toLowerCase() === `127.0.0.1:${port}`;

const BEARER = /^Bearer\s+(\S+)$/i;

const isUnauthenticatedPublicPath = (
  pathname: string,
  method: string,
  serviceAuthorized: boolean,
) =>
  (method === "GET" &&
    (pathname === "/host/status" ||
      pathname === "/find" ||
      pathname.startsWith("/assets/") ||
      pathname.startsWith("/pages/"))) ||
  (serviceAuthorized && (pathname === "/admin/shutdown" || pathname === "/admin/window"));

export async function readRequestIdentity(
  headers: Readonly<Record<string, string | undefined>>,
  path: string,
  options: IdentityOptions,
  method = "GET",
  serviceAuthorized = false,
  peerAddress?: string,
  rawRequest?: IncomingMessage,
): Promise<IdentityResult> {
  const expectedService = headers[HOST_RUNTIME_SERVICE_HEADER];
  let queryServices: string[];
  try {
    const search = new URL(path, "http://127.0.0.1").searchParams;
    queryServices = search.getAll(HOST_RUNTIME_SERVICE_QUERY);
    // An event stream cannot send headers: a Page's load rides its query, as the runtime does.
    const load = search.get(PAGE_LOAD_QUERY);
    if (headers.origin === OPAQUE_ORIGIN && load && headers[PAGE_LOAD_HEADER] === undefined)
      headers = { ...headers, [PAGE_LOAD_HEADER]: load };
  } catch {
    return { refusal: { code: "identity.path", detail: "Request path cannot be normalized." } };
  }
  if (
    (expectedService !== undefined && expectedService !== hostOwnership.serviceName) ||
    queryServices.some((value) => value !== hostOwnership.serviceName)
  )
    return {
      refusal: {
        code: "runtime.owner-mismatch",
        detail: `Caller requires '${expectedService ?? queryServices.join(",")}', but this host is '${hostOwnership.serviceName}'.`,
      },
    };
  // EventSource cannot set headers: caller admission consumes the same owner evidence, validated above.
  if (expectedService === undefined && queryServices.length)
    headers = { ...headers, [HOST_RUNTIME_SERVICE_HEADER]: queryServices[0] };
  // The platform hands an absolute URL; its pathname keeps the request's own encoding.
  const pathname = URL.canParse(path, "http://127.0.0.1")
    ? normalizePePath(new URL(path, "http://127.0.0.1").pathname)
    : null;
  if (pathname === null)
    return { refusal: { code: "identity.path", detail: "Request path cannot be normalized." } };
  const host = headers.host ?? "";
  const permission = requestPermission(pathname, method);
  const origin = headers.origin;
  const refuse = (
    code: AdmissionRefusalCode,
    detail: string,
    status: 401 | 403 = 403,
  ): IdentityResult => ({
    refusal: { code, detail },
    ...(status !== 403 ? { status } : {}),
  });

  const localPeer = isLoopbackPeer(peerAddress);
  const forwarded = hasForwardingHeaders(headers);
  const directLoopback = isDirectLoopback(headers, peerAddress, options.port());

  const { browser, navigation, staticResource } = browserFetch(headers, pathname, method);
  const browserWebBuild = headers["x-pe-web-build"];
  const checkBrowserAdmission = (): IdentityResult | null => {
    if (
      options.webBuild &&
      browser &&
      !navigation &&
      !staticResource &&
      method !== "GET" &&
      method !== "HEAD" &&
      method !== "OPTIONS" &&
      browserWebBuild !== undefined &&
      browserWebBuild !== options.webBuild
    )
      return refuse(
        "context.missing",
        "Web bundle build does not match the running host; reload required.",
      );
    if (
      browser &&
      !navigation &&
      !staticResource &&
      expectedService === undefined &&
      queryServices.length === 0
    )
      return refuse(
        "runtime.owner-missing",
        "Browser API requests require their original runtime service identity.",
      );
    return null;
  };

  // Four principals, decided here and nowhere else:
  // - pea: a T3 thread bearer, honored only on the direct loopback and never from a browser. It
  //   is the Pea caller of the thread's live turn; a bearer T3 does not know is refused, never
  //   read as an external MCP client.
  // - owner: the local person (direct loopback, no T3 credential, or an owner session), or a
  //   remote owner session. Remote is never promoted to `principal: { kind: "local" }`.
  // - client: any other paired T3 session, read-only on Pe; it never mints a browser context.
  // - guest: a Guest Share visitor, or any credential T3 rejected: refused on every Pe path.
  let result: IdentityResult;
  let pea: Caller | undefined;
  let readOnly = false;
  let retireHop: (() => void) | undefined;
  const bearer = options.resolvePeaBearer ? headers.authorization?.match(BEARER)?.[1] : undefined;
  if (bearer) {
    if (!directLoopback)
      return refuse("identity.local-only", "A T3 thread bearer is honored only on the loopback.");
    if (origin !== undefined || headers["sec-fetch-site"] !== undefined)
      return refuse("context.unknown", "A browser request cannot present a T3 thread bearer.");
    const resolved = await options.resolvePeaBearer!(bearer).catch(() => undefined);
    if (resolved === "guest")
      return refuse("identity.host", "Guest Share turns have no Pe access.", 403);
    if (!resolved)
      return refuse("context.unknown", "T3 does not know this bearer, or its thread ended.", 401);
    retireHop = resolved.retireHop;
    // T3's bearer proves the run; the engine's call id only names a call inside it.
    const engineCallId =
      resolved.caller.kind === "pea" && resolved.caller.run
        ? headers[HOST_ENGINE_CALL_HEADER]
        : undefined;
    pea =
      engineCallId && resolved.caller.kind === "pea" && resolved.caller.run
        ? Object.freeze({
            ...resolved.caller,
            run: Object.freeze({ ...resolved.caller.run, engineCallId }),
          })
        : resolved.caller;
    result = {
      principal: { kind: "local" },
      // Nested hops carry this hop's pinned context token instead of the mutable thread bearer so
      // in-flight tool calls never drift to a newer turn or escalate if the thread changes turns.
      headers: {
        ...(resolved.hopContext
          ? { [HOST_CONTEXT_HEADER]: resolved.hopContext }
          : { authorization: headers.authorization! }),
        ...(engineCallId ? { [HOST_ENGINE_CALL_HEADER]: engineCallId } : {}),
      },
      caller: pea,
      ...(retireHop ? { retireHop } : {}),
    };
  } else {
    const publicPath = isUnauthenticatedPublicPath(pathname, method, serviceAuthorized);
    let auth: T3PluginAuthResult = { kind: "absent" };
    if (options.authenticateRequest && rawRequest && (!directLoopback || !publicPath))
      auth = await options
        .authenticateRequest(rawRequest)
        .catch(() => ({ kind: "rejected" }) as const);
    if (auth.kind === "rejected") {
      const refused = refuse("identity.host", "The host server refused this request's credential.");
      return directLoopback && navigation && method === "GET"
        ? { ...refused, signIn: true }
        : refused;
    }
    if (auth.kind === "authenticated" && auth.role === "guest")
      return refuse("identity.host", "Guest Share visitors have no Pe access.", 403);
    readOnly = auth.kind === "authenticated" && auth.role === "client";
    // An MCP session is an external caller context: a client is never promoted to one.
    if (readOnly && permission === "mcp")
      return refuse("identity.host", "A client session reads Pe; it cannot open an MCP session.");
    if (directLoopback) {
      const browserRefusal = checkBrowserAdmission();
      if (browserRefusal) return browserRefusal;
      const normalizedHost = host.trim().toLowerCase();
      result =
        origin !== undefined &&
        origin !== `http://${normalizedHost}` &&
        origin !== options.frontendOrigin &&
        !opaqueAdmitted(headers, path, method)
          ? refuse("identity.origin", "Origin is not this host or its recorded checkout frontend.")
          : {
              principal: { kind: "local" },
              headers: origin ? { origin } : {},
              caller: { kind: "anonymous" },
            };
    } else if (options.authenticateRequest) {
      if (!rawRequest)
        return refuse(
          "identity.host",
          "Request cannot be authenticated without an underlying transport request.",
          401,
        );
      if (auth.kind !== "authenticated")
        return refuse("identity.host", "Request was not authenticated by the host server.", 401);
      const browserRefusal = checkBrowserAdmission();
      if (browserRefusal) return browserRefusal;
      const remoteAuthority =
        headers["x-forwarded-host"]?.split(",")[0]?.trim() || host || peerAddress || "remote";
      result = {
        principal: {
          kind: "tailnet",
          login: `${auth.role}${auth.sessionKind ? `:${auth.sessionKind}` : ""}`,
          authority: remoteAuthority,
        },
        headers: origin ? { origin } : {},
        caller: { kind: "anonymous" },
      };
    } else {
      result = refuse(
        "identity.host",
        localPeer
          ? forwarded
            ? "Forwarded requests are not admitted without host authentication."
            : "Host is not the canonical loopback authority."
          : "A network peer is never admitted.",
        403,
      );
    }
  }

  if ("refusal" in result) return result;

  if (!directLoopback) {
    if (pathname.startsWith("/admin/"))
      return refuse(
        "identity.local-only",
        "This control is available only on the local loopback authority.",
      );
  }

  const rawMinted: ReturnType<typeof callerOf> =
    serviceAuthorized && directLoopback
      ? { caller: { kind: "service", service: hostOwnership.serviceName } as Caller }
      : pea
        ? { caller: pea }
        : readOnly
          ? { caller: { kind: "anonymous" } }
          : callerOf(result.principal, headers);
  const nestedEngineCallId = headers[HOST_ENGINE_CALL_HEADER];
  const minted: ReturnType<typeof callerOf> =
    !pea &&
    "caller" in rawMinted &&
    nestedEngineCallId &&
    rawMinted.caller.kind === "pea" &&
    rawMinted.caller.run
      ? {
          caller: Object.freeze({
            ...rawMinted.caller,
            run: Object.freeze({ ...rawMinted.caller.run, engineCallId: nestedEngineCallId }),
          }),
        }
      : rawMinted;
  const offPage = "caller" in minted ? loadOffItsPage(minted.caller, pathname) : null;
  if (offPage) {
    retireHop?.();
    return refuse("page.use-page-door", offPage);
  }

  result =
    "refusal" in minted
      ? (retireHop?.(), refuse(minted.refusal.code, minted.refusal.detail))
      : {
          ...result,
          caller: minted.caller,
          headers: {
            ...result.headers,
            ...(headers[HOST_CONTEXT_HEADER]
              ? { [HOST_CONTEXT_HEADER]: headers[HOST_CONTEXT_HEADER] }
              : {}),
          },
        };
  if ("refusal" in result) return result;

  try {
    admitRequest(result.caller, permission, `${method} ${pathname}`);
  } catch (error) {
    retireHop?.();
    if (!(error instanceof Refused)) throw error;
    return refuse(error.refusal.code, error.refusal.reason);
  }

  const selected = pea || readOnly ? {} : browserContextHeaders(result.principal, headers);
  result = {
    ...result,
    headers: {
      ...result.headers,
      ...selected,
      ...(selected.cookie ? { cookie: selected.cookie } : {}),
    },
  };
  // Only this origin's own navigation mints: the page's hidden re-admission frame (same-origin), a
  // typed or opened address (none), or a client that sends no fetch metadata. Another site's frame
  // or link reads the page as the anonymous caller it arrived as.
  const ownNavigation =
    navigation && ["same-origin", "none", undefined].includes(headers["sec-fetch-site"]);
  // The local person and a remote owner session hold Pe's browser write context; a client never.
  if (!pea && !readOnly && ownNavigation && !pathname.startsWith("/pages"))
    result = { ...result, setCookie: mintBrowserContext(result.principal, headers) };
  return result;
}

/** The declared API owns product permissions; protocol and machine lifecycle are separate transports. */
function requestPermission(path: string, method: string): RoutePermission {
  if (method === nativeReadResolveEndpoint.method && path === nativeReadResolveEndpoint.path)
    return "read";
  // `path` was already decoded once by `normalizePePath`; never double-decode route params.
  const declared = matchPeRoute(method === "HEAD" ? "GET" : method, path, { decodeParams: false });
  if (declared) return declared.route.permission;
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return "read";
  if (path === PE_MCP_PATH) return "mcp";
  if (path === "/admin/shutdown" || path === "/admin/window") return "service";
  if (method === "POST" && (path === "/host/update" || path === "/host/update/automatic"))
    return "admin";
  return "caller";
}

/**
 * The one place a refusal is counted: admission refuses here, and a door's 403 names its code in
 * `x-pe-refusal`. Only the closed code leaves the machine; a code outside the set is `refused`.
 */
function countRefusal(telemetry: ReceiptExporter | undefined, code: string) {
  const parsed = receiptReasonCodeSchema.safeParse(code);
  const fact: ReceiptFact = {
    kind: "usage",
    event: "refusal_count",
    counters: { reasonCode: parsed.success ? parsed.data : "refused", count: 1 },
  };
  if (telemetry) telemetry.track(telemetry.record(fact));
  else recordHostFact(fact);
}

/** A global router middleware also covers unmatched/static requests and WebSocket upgrades. */
export type IdentityLayerOptions = Omit<IdentityOptions, "frontendOrigin"> & {
  /** Read on each request's fiber: the dev frontend's URL settles after the layer is built. */
  readonly frontendOrigin: Effect.Effect<string | undefined>;
};

const rawNodeRequest = (
  request: HttpServerRequest.HttpServerRequest,
): IncomingMessage | undefined => {
  try {
    const incoming = NodeHttpServerRequest.toIncomingMessage(request);
    return incoming && "socket" in incoming ? (incoming as IncomingMessage) : undefined;
  } catch {
    return undefined;
  }
};

export const requestIdentityLayer = (options: IdentityLayerOptions) =>
  HttpRouter.middleware<{
    provides: import("@pe/host-internal/request-contracts").RequestIdentity;
  }>()(
    (handler) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        // A sandboxed Page's request is cross-origin (ADR 0062); its preflight grants nothing.
        if (
          request.method === "OPTIONS" &&
          request.headers.origin === OPAQUE_ORIGIN &&
          request.headers["access-control-request-method"]
        )
          return HttpServerResponse.empty({ status: 204, headers: pagePreflight });
        const path = request.url.split("?", 1)[0]!;
        let serviceAuthorized = false;
        if (request.method === "POST" && ["/admin/shutdown", "/admin/window"].includes(path)) {
          const lifecycle = yield* Effect.serviceOption(HostLifecycle);
          if (lifecycle._tag === "Some") {
            // Never await the claim handle here (L5): if /admin/shutdown arrives before
            // onListening or after a failed claim, polling resolves immediately without hanging.
            const polled = yield* Deferred.poll(lifecycle.value.handle);
            if (polled._tag === "Some") {
              const handleExit = yield* Effect.exit(polled.value);
              if (Exit.isSuccess(handleExit)) {
                const body = yield* Effect.orElseSucceed(request.json, () => null);
                serviceAuthorized = authorizeShutdownFor(handleExit.value)(request.headers, body);
              } else if (
                path === "/admin/shutdown" &&
                lifecycle.value.requestShutdown &&
                request.headers.origin === undefined &&
                request.headers["sec-fetch-site"] === undefined
              ) {
                serviceAuthorized = true;
              }
            } else if (
              path === "/admin/shutdown" &&
              lifecycle.value.requestShutdown &&
              request.headers.origin === undefined &&
              request.headers["sec-fetch-site"] === undefined
            ) {
              serviceAuthorized = true;
            }
          }
        }
        const frontendOrigin = yield* options.frontendOrigin;
        const rawReq = rawNodeRequest(request);
        const peerAddress =
          Option.getOrUndefined(request.remoteAddress) ?? rawReq?.socket?.remoteAddress;
        const identity = yield* Effect.promise(() =>
          readRequestIdentity(
            request.headers,
            request.originalUrl,
            { ...options, frontendOrigin },
            request.method,
            serviceAuthorized,
            peerAddress,
            rawReq,
          ),
        );
        if ("refusal" in identity) {
          countRefusal(options.telemetry, identity.refusal.code);
          if (identity.signIn)
            return HttpServerResponse.empty({
              status: 303,
              headers: { location: signInLocation(request.url), "cache-control": "no-store" },
            });
          return HttpServerResponse.jsonUnsafe(
            { refusal: identity.refusal },
            {
              status: identity.status ?? 403,
              headers: {
                [REFUSAL_HEADER]: identity.refusal.code,
                ...(options.webBuild ? { "x-pe-web-build": options.webBuild } : {}),
                // A Page reads its own refusal across its opaque origin; the body grants nothing.
                ...(request.headers.origin === OPAQUE_ORIGIN ? pageCors : {}),
              },
            },
          );
        }
        const admission = yield* Effect.try({
          try: () => admittedRequestIdentity(identity.caller, readSessionScope(request.headers)),
          catch: () => "Invalid request target headers",
        }).pipe(Effect.result);
        if (admission._tag === "Failure") {
          identity.retireHop?.();
          return HttpServerResponse.jsonUnsafe({ message: admission.failure }, { status: 400 });
        }
        const admitted = admission.success;
        const normalizedPath =
          normalizePePath(new URL(request.originalUrl, "http://127.0.0.1").pathname) ?? path;
        const door = matchPeRoute(request.method, normalizedPath, { decodeParams: false })?.id;
        const fiberOwned =
          path === nativeReadResolveEndpoint.path ||
          door === "operation.call" ||
          door === "action.cancel" ||
          door === "blobs.put" ||
          door === "actions.read";
        const run = Effect.provideService(handler, RequestIdentity, admitted).pipe(
          Effect.provideService(
            ResourceConnectionOwner,
            (identity.headers.cookie ??
              identity.headers[HOST_CONTEXT_HEADER] ??
              identity.headers.authorization)
              ? createHash("sha256")
                  .update(
                    JSON.stringify([
                      identity.principal,
                      identity.headers.cookie ??
                        identity.headers[HOST_CONTEXT_HEADER] ??
                        identity.headers.authorization,
                    ]),
                  )
                  .digest("hex")
              : null,
          ),
        );
        const execute = fiberOwned
          ? run
          : Effect.flatMap(Effect.context<never>(), (services) =>
              Effect.promise((signal) =>
                withInvocationContext(
                  {
                    hostBaseUrl: `http://127.0.0.1:${options.port()}`,
                    principal: identity.principal,
                    caller: identity.caller,
                    headers: identity.headers,
                  },
                  // Promise adapters still use the caller headers and principal from this carrier.
                  // effect-edge: als-crossing
                  () => Effect.runPromiseExitWith(services)(run, { signal }),
                ),
              ).pipe(Effect.flatMap((exit) => exit)),
            );
        const response = yield* execute.pipe(
          Effect.ensuring(Effect.sync(() => identity.retireHop?.())),
        );
        const refused = response.headers[REFUSAL_HEADER];
        if (response.status === 403 && refused) countRefusal(options.telemetry, refused);
        // No other site frames a host page; a response that names its own policy keeps it.
        const framed = response.headers["content-security-policy"]
          ? response
          : HttpServerResponse.setHeader(
              response,
              "content-security-policy",
              "frame-ancestors 'self'",
            );
        // An admitted opaque origin is one of this host's Pages: it may read the answer it was given.
        const shared =
          request.headers.origin === OPAQUE_ORIGIN
            ? HttpServerResponse.setHeaders(framed, pageCors)
            : framed;
        const stamped = options.webBuild
          ? HttpServerResponse.setHeader(shared, "x-pe-web-build", options.webBuild)
          : shared;
        return identity.setCookie
          ? HttpServerResponse.setHeader(stamped, "set-cookie", identity.setCookie)
          : stamped;
      }).pipe(
        // Node socket closure must interrupt the handler or its Promise adapter.
        Effect.interruptible,
      ),
    { global: true },
  );
