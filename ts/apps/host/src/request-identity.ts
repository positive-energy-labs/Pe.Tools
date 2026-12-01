import { nativeReadResolveEndpoint } from "../../../packages/agent-contracts/src/native-read-endpoint.ts";
import { createHash } from "node:crypto";
import { ResourceConnectionOwner } from "./request-services.ts";
import { RequestIdentity, admittedRequestIdentity } from "@pe/host-internal/request-identity";
import { readSessionScope } from "./sdk-session.ts";
import { Deferred, Effect, Option, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import {
  BRIDGE_PATH,
  HOST_CONTEXT_HEADER,
  HOST_RUNTIME_SERVICE_HEADER,
  HOST_RUNTIME_SERVICE_QUERY,
} from "@pe/host-contracts/contracts";
import { hostOwnership } from "./host-ownership.ts";
import {
  T3_CONTEXT_PATH,
  T3_CONTEXT_SECRET_HEADER,
  withInvocationContext,
  type RequestPrincipal,
} from "@pe/runtime/context";
import {
  receiptReasonCodeSchema,
  type AdmissionRefusalCode,
  type Caller,
  type MachineShare,
  type ReceiptFact,
} from "@pe/agent-contracts";
import { matchPeRoute } from "@pe/mcps/product-catalog";
import { T3ContextRequest } from "@pe/mcps/server";
import {
  admitRequest,
  callerOf,
  browserContextHeaders,
  exchangeT3Context,
  mintBrowserContext,
  OPAQUE_ORIGIN,
  PAGE_LOAD_HEADER,
  PAGE_LOAD_QUERY,
  pageLoadOf,
  pageRoot,
  REFUSAL_HEADER,
  type RoutePermission,
} from "./control.ts";
import { Refused } from "@pe/host-internal/refused";
import { recordHostFact, type ReceiptExporter } from "./receipt-export.ts";
import { recordBoundMcpCall } from "./mcp-analytics.ts";
import { HostLifecycle } from "./host-lifecycle.ts";
import { authorizeShutdownFor } from "@pe/host-contracts/pe-service-host";
import { deviceCredential, DEVICE_COOKIE, type Devices } from "./remote-device.ts";
import type { DeviceTransport } from "@pe/host-contracts/pe-api";

export type IdentityResult =
  | {
      readonly principal: RequestPrincipal;
      readonly headers: Readonly<Record<string, string>>;
      /** Minted from the transport and `x-pe-context`; never from a body or page header. */
      readonly caller: Caller;
      readonly setCookie?: string;
      readonly device?: string;
    }
  | { readonly refusal: { readonly code: AdmissionRefusalCode; readonly detail: string } };

export interface IdentityOptions {
  readonly devices?: Devices;
  /** Where refusals are counted; the host's own receipt export when absent. */
  readonly telemetry?: ReceiptExporter;
  readonly port: () => number;
  /** The recorded checkout frontend origin, if one has settled. */
  readonly frontendOrigin: string | undefined;
  readonly share: {
    read(): Promise<MachineShare>;
    observe(result: IdentityResult, path: string, from: string): void;
  };
}

/** A Page's own static file: what a module script or stylesheet it imports reads, with no token. */
const PAGE_ASSET =
  /^\/pages\/[^/]+\/(?:[^/]+\/)*[^/]+\.(?:m?js|css|json|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|otf|wasm|txt|csv)$/i;
/**
 * An opaque origin this host admits (ADR 0062): a live Page load this host minted, or a plain read
 * of a Page's static file. Any other opaque origin is another site's sandbox. Either way the caller
 * is the Page or anonymous, never the person (`callerOf`).
 */
function opaqueAdmitted(
  headers: Readonly<Record<string, string | undefined>>,
  path: string,
  method: string,
) {
  if (headers.origin !== OPAQUE_ORIGIN) return false;
  if (pageLoadOf(headers[PAGE_LOAD_HEADER])) return true;
  return method === "GET" && PAGE_ASSET.test(path.split("?")[0]!);
}

/** Only URL authority normalization is allowed; no credentials, path, or forwarded-host fallback. */
function authority(value: string): string | undefined {
  if (!/^[a-z0-9.-]+(?::[0-9]+)?$/i.test(value)) return undefined;
  try {
    return new URL(`https://${value}`).host;
  } catch (error) {
    console.warn("ts/apps/host/src/request-identity.ts: fallback after failure", error);
    return undefined;
  }
}

export async function readRequestIdentity(
  headers: Readonly<Record<string, string | undefined>>,
  path: string,
  options: IdentityOptions,
  method = "GET",
  serviceAuthorized = false,
  peerAddress?: string,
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
  let pathname: string;
  try {
    pathname =
      new URL(
        decodeURIComponent(new URL(path, "http://127.0.0.1").pathname)
          .replaceAll("\\", "/")
          .replace(/\/{2,}/g, "/"),
        "http://127.0.0.1",
      ).pathname.replace(/\/$/, "") || "/";
  } catch {
    return { refusal: { code: "identity.path", detail: "Request path cannot be normalized." } };
  }
  const host = headers.host ?? "";
  const permission = requestPermission(pathname, method);
  const origin = headers.origin;
  const refuse = (code: AdmissionRefusalCode, detail: string): IdentityResult => ({
    refusal: { code, detail },
  });
  const browser = origin !== undefined || headers["sec-fetch-site"] !== undefined;
  const navigation =
    (method === "GET" || method === "HEAD") &&
    (headers.accept ?? "").includes("text/html") &&
    (headers["sec-fetch-mode"] === "navigate" ||
      ["document", "iframe"].includes(headers["sec-fetch-dest"] ?? ""));
  const staticResource =
    (method === "GET" || method === "HEAD") &&
    ((headers["sec-fetch-dest"] === "worker" &&
      headers["sec-fetch-site"] === "same-origin" &&
      /^\/assets\/[^/]+\.js$/i.test(pathname)) ||
      (["script", "style", "image", "font", "manifest"].includes(headers["sec-fetch-dest"] ?? "") &&
        (/\.(?:m?js|css|png|jpe?g|gif|svg|ico|woff2?|ttf|webmanifest|map)$/i.test(pathname) ||
          // The app's own manifest; never a general .json allowance.
          pathname === "/manifest.json")));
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
  const anonymous: Caller = { kind: "anonymous" };
  // The host listens on loopback only; a tailnet caller arrives through Serve, a local peer.
  const localPeer =
    peerAddress === undefined || ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(peerAddress);
  if (!localPeer) return refuse("identity.host", "A network peer is never admitted.");
  let result: IdentityResult;
  if (host === `127.0.0.1:${options.port()}`) {
    const proxyIdentity = Object.keys(headers).some((key) => key.startsWith("tailscale-"));
    result = proxyIdentity
      ? refuse("identity.forged-proxy", "Proxy identity is not accepted on the local authority.")
      : origin !== undefined &&
          origin !== `http://127.0.0.1:${options.port()}` &&
          origin !== options.frontendOrigin &&
          !opaqueAdmitted(headers, path, method)
        ? refuse("identity.origin", "Origin is not this host or its recorded checkout frontend.")
        : { principal: { kind: "local" }, headers: origin ? { origin } : {}, caller: anonymous };
  } else {
    const share = await options.share.read();
    const shared =
      share.state === "on" && share.desired === "on" && share.url ? new URL(share.url) : undefined;
    const login = headers["tailscale-user-login"]?.trim();
    result =
      !shared || authority(host) !== shared.host
        ? refuse(
            "identity.host",
            "Host is neither canonical loopback nor the verified sharing authority.",
          )
        : origin !== undefined && origin !== shared.origin && !opaqueAdmitted(headers, path, method)
          ? refuse("identity.origin", "Origin is not the verified sharing origin.")
          : !login
            ? refuse(
                "identity.missing-user",
                "Serve user identity is required; tagged devices and Funnel are not admitted.",
              )
            : {
                principal: { kind: "tailnet", login, authority: shared.host },
                caller: anonymous,
                headers: {
                  host: shared.host,
                  "tailscale-user-login": login,
                  ...(headers["tailscale-user-name"]
                    ? { "tailscale-user-name": headers["tailscale-user-name"] }
                    : {}),
                  ...(headers["tailscale-user-profile-pic"]
                    ? { "tailscale-user-profile-pic": headers["tailscale-user-profile-pic"] }
                    : {}),
                  ...(origin !== undefined ? { origin } : {}),
                },
              };
  }
  if (
    "principal" in result &&
    result.principal.kind !== "local" &&
    (pathname === BRIDGE_PATH ||
      pathname === "/admin/shutdown" ||
      pathname === "/admin/window" ||
      pathname === "/pe/share" ||
      pathname.startsWith("/pe/share/"))
  )
    result = refuse(
      "identity.local-only",
      "The bridge, SDK shutdown, window and share switch are local-only.",
    );
  if ("principal" in result) {
    const credential = deviceCredential(headers);
    const publicNavigation =
      navigation &&
      (pathname === "/" ||
        /^\/(?:chat|settings|open|machine|design-system|captures)(?:\/|$)/.test(pathname) ||
        /^\/pages\/[^/]+\/?$/.test(pathname));
    const publicAsset =
      (staticResource && (pathname.startsWith("/assets/") || pathname.startsWith("/pages/"))) ||
      (method === "GET" && /^\/captures\/[0-9a-f]{64}\.png$/.test(pathname));
    const pairingDoor = pathname === "/pe/pair" || pathname === "/pe/environment";
    const transport: DeviceTransport = result.principal.kind === "tailnet" ? "tailnet" : "ssh";
    let device: ReturnType<Devices["authenticate"]> | undefined;
    if (credential) {
      try {
        if (!options.devices)
          throw new Refused({
            code: "device.unpaired",
            door: pathname,
            reason: "Device pairing is unavailable.",
          });
        device = options.devices.authenticate(
          credential.token,
          transport,
          result.principal.kind === "tailnet" ? result.principal.login : undefined,
        );
        if (device.audience !== credential.audience)
          throw new Refused({
            code: "device.unpaired",
            door: pathname,
            reason: "Device credential has the wrong audience.",
          });
        if (
          device.audience === "mcp" &&
          pathname !== "/mcp" &&
          headers["x-pe-context"] === undefined
        )
          throw new Refused({
            code: "device.unpaired",
            door: pathname,
            reason: "This credential is for the MCP door only.",
          });
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        if (!pairingDoor && !publicNavigation && !publicAsset)
          return refuse(error.refusal.code, error.refusal.reason);
        device = undefined;
      }
    }
    const isRemote = result.principal.kind !== "local" || !!credential;
    if (method === "POST" && pathname === T3_CONTEXT_PATH && (isRemote || browser))
      return refuse("identity.local-only", "The T3 context exchange admits local MCP processes.");
    if (
      isRemote &&
      (matchPeRoute(method, pathname)?.route.localOnly ||
        pathname === BRIDGE_PATH ||
        pathname.startsWith("/admin/"))
    )
      return refuse(
        "identity.local-only",
        "This control is available only to a human at the host.",
      );
    const publicDoor =
      pathname === "/pe/pair" ||
      pathname === "/pe/environment" ||
      pathname === "/mcp" ||
      publicNavigation ||
      publicAsset;
    const minted =
      serviceAuthorized && result.principal.kind === "local"
        ? { caller: { kind: "service", service: hostOwnership.serviceName } as Caller }
        : callerOf(result.principal, headers);
    // ADR 0062 rule 3: a load names its Page only on that Page's own paths. Anywhere else (`/call`,
    // `/pe/resources`, another Page) the request is refused, never read as that Page or as no one.
    if ("caller" in minted && minted.caller.kind === "page" && minted.caller.load) {
      const root = pageRoot(minted.caller.page);
      if (pathname !== root && !pathname.startsWith(`${root}/`))
        return refuse(
          "page.use-page-door",
          `This request carries the load of ${minted.caller.page}, which works only under ${root}/.`,
        );
    }
    if (
      device?.audience === "browser" &&
      headers.origin !== OPAQUE_ORIGIN &&
      "caller" in minted &&
      (minted.caller.kind === "anonymous" || minted.caller.kind === "human")
    )
      minted.caller = {
        kind: "human",
        via: transport,
        device: device.id,
        ...(device.login ? { login: device.login } : {}),
      };
    result =
      "refusal" in minted
        ? refuse(minted.refusal.code, minted.refusal.detail)
        : {
            ...result,
            caller: minted.caller,
            device: device?.id,
            headers: {
              ...result.headers,
              ...(headers[HOST_CONTEXT_HEADER]
                ? { [HOST_CONTEXT_HEADER]: headers[HOST_CONTEXT_HEADER] }
                : {}),
              ...(credential?.audience === "mcp"
                ? { authorization: `Bearer ${credential.token}` }
                : {}),
            },
          };
    if ("principal" in result) {
      try {
        const share = isRemote ? await options.share.read() : undefined;
        admitRequest(
          result.caller,
          permission,
          `${method} ${pathname}`,
          isRemote && !publicDoor
            ? {
                paired: !!device || result.caller.kind === "external-mcp",
                allowAdministration: share?.allowRemoteAdministration === true,
              }
            : undefined,
        );
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        result = refuse(error.refusal.code, error.refusal.reason);
      }
    }
    if ("principal" in result) {
      const selected = browserContextHeaders(result.principal, headers);
      const cookies = [
        selected.cookie,
        browser && device && credential?.audience === "browser"
          ? `${DEVICE_COOKIE}=${credential.token}`
          : undefined,
      ].filter((value): value is string => value !== undefined);
      result = {
        ...result,
        headers: {
          ...result.headers,
          ...selected,
          ...(cookies.length ? { cookie: cookies.join("; ") } : {}),
        },
      };
    }
    // Only this origin's own navigation mints: the page's hidden re-admission frame (same-origin), a
    // typed or opened address (none), or a client that sends no fetch metadata. Another site's frame
    // or link reads the page as the anonymous caller it arrived as.
    const ownNavigation =
      navigation && ["same-origin", "none", undefined].includes(headers["sec-fetch-site"]);
    if ("principal" in result && !isRemote && ownNavigation && !pathname.startsWith("/pages"))
      result = { ...result, setCookie: mintBrowserContext(result.principal, headers) };
  }
  options.share.observe(result, pathname, host);
  return result;
}

/** The declared API owns product permissions; protocol and machine lifecycle are separate transports. */
function requestPermission(path: string, method: string): RoutePermission {
  if (method === nativeReadResolveEndpoint.method && path === nativeReadResolveEndpoint.path)
    return "read";
  const declared = matchPeRoute(method === "HEAD" ? "GET" : method, path);
  if (declared) return declared.route.permission;
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return "read";
  if (path === "/mcp" || (method === "POST" && path === T3_CONTEXT_PATH)) return "mcp";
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

/** What a sandboxed Page may read across its opaque origin: never with credentials. */
const pageCors = {
  "access-control-allow-origin": OPAQUE_ORIGIN,
  "access-control-expose-headers": "*",
  vary: "origin",
} as const;

/** A global router middleware also covers unmatched/static requests and WebSocket upgrades. */
export type IdentityLayerOptions = Omit<IdentityOptions, "frontendOrigin"> & {
  /** Read on each request's fiber: the dev frontend's URL settles after the layer is built. */
  readonly frontendOrigin: Effect.Effect<string | undefined>;
};

export const requestIdentityLayer = (options: IdentityLayerOptions) =>
  HttpRouter.middleware<{
    provides: import("@pe/host-internal/request-contracts").RequestIdentity;
  }>()(
    (handler) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        // A sandboxed Page's request is cross-origin (ADR 0062). Its preflight grants nothing: the
        // request itself is admitted below, and only as the Page or anonymous. No credentials are
        // allowed, so the wildcards hold.
        if (
          request.method === "OPTIONS" &&
          request.headers.origin === OPAQUE_ORIGIN &&
          request.headers["access-control-request-method"]
        )
          return HttpServerResponse.empty({
            status: 204,
            headers: {
              ...pageCors,
              "access-control-allow-methods": "*",
              "access-control-allow-headers": "*",
              "access-control-max-age": "600",
            },
          });
        let serviceAuthorized = false;
        if (
          request.method === "POST" &&
          ["/admin/shutdown", "/admin/window"].includes(request.url.split("?")[0]!)
        ) {
          const lifecycle = yield* Effect.serviceOption(HostLifecycle);
          if (lifecycle._tag === "Some") {
            const handle = yield* Deferred.await(lifecycle.value.handle);
            const body = yield* Effect.orElseSucceed(request.json, () => null);
            serviceAuthorized = authorizeShutdownFor(handle)(request.headers, body);
          }
        }
        const frontendOrigin = yield* options.frontendOrigin;
        const identity = yield* Effect.promise(() =>
          readRequestIdentity(
            request.headers,
            request.originalUrl,
            { ...options, frontendOrigin },
            request.method,
            serviceAuthorized,
            Option.getOrUndefined(request.remoteAddress),
          ),
        );
        if ("refusal" in identity) {
          countRefusal(options.telemetry, identity.refusal.code);
          return HttpServerResponse.jsonUnsafe(identity, {
            status: 403,
            headers: {
              [REFUSAL_HEADER]: identity.refusal.code,
              // A Page reads its own refusal across its opaque origin; the body grants nothing.
              ...(request.headers.origin === OPAQUE_ORIGIN ? pageCors : {}),
            },
          });
        }
        if (request.method === "POST" && request.originalUrl.split("?")[0] === T3_CONTEXT_PATH) {
          const body = yield* request.json.pipe(
            Effect.flatMap(
              Schema.decodeUnknownEffect(T3ContextRequest, { onExcessProperty: "error" }),
            ),
            Effect.result,
          );
          if (body._tag === "Failure")
            return HttpServerResponse.jsonUnsafe(
              { message: "Invalid T3 call identity." },
              { status: 400 },
            );
          const exchange = yield* exchangeT3Context(
            request.headers[T3_CONTEXT_SECRET_HEADER] ?? "",
            body.success,
          ).pipe(Effect.result);
          if (exchange._tag === "Failure") {
            const { code, detail } = exchange.failure;
            if (code === "t3.disabled") return HttpServerResponse.empty({ status: 404 });
            countRefusal(options.telemetry, code);
            return HttpServerResponse.jsonUnsafe(
              { refusal: { code, detail } },
              {
                status: code === "context.unknown" ? 403 : 409,
                headers: { [REFUSAL_HEADER]: code },
              },
            );
          }
          const evidence = body.success;
          if (options.telemetry && "toolName" in evidence && evidence.toolName) {
            const bound = callerOf(identity.principal, {
              [HOST_CONTEXT_HEADER]: exchange.success.context,
            });
            if ("caller" in bound)
              recordBoundMcpCall(options.telemetry, bound.caller, evidence.toolName);
          }
          return HttpServerResponse.jsonUnsafe(exchange.success, {
            headers: { "cache-control": "no-store" },
          });
        }
        const admission = yield* Effect.try({
          try: () => admittedRequestIdentity(identity.caller, readSessionScope(request.headers)),
          catch: () => "Invalid request target headers",
        }).pipe(Effect.result);
        if (admission._tag === "Failure")
          return HttpServerResponse.jsonUnsafe({ message: admission.failure }, { status: 400 });
        const admitted = admission.success;
        const path = request.url.split("?")[0];
        const door = matchPeRoute(request.method, path)?.id;
        const fiberOwned =
          path === nativeReadResolveEndpoint.path ||
          door === "operation.call" ||
          door === "action.cancel" ||
          door === "blobs.put" ||
          door === "agent-settings.get" ||
          door === "agent-settings.act" ||
          door === "actions.read";
        const run = Effect.provideService(handler, RequestIdentity, admitted).pipe(
          Effect.provideService(
            ResourceConnectionOwner,
            (identity.headers.cookie ?? identity.headers[HOST_CONTEXT_HEADER])
              ? createHash("sha256")
                  .update(
                    JSON.stringify([
                      identity.principal,
                      identity.headers.cookie ?? identity.headers[HOST_CONTEXT_HEADER],
                    ]),
                  )
                  .digest("hex")
              : null,
          ),
        );
        const response = fiberOwned
          ? yield* run
          : yield* Effect.flatMap(Effect.context<never>(), (services) =>
              Effect.promise((signal) =>
                withInvocationContext(
                  {
                    hostBaseUrl: `http://127.0.0.1:${options.port()}`,
                    principal: identity.principal,
                    caller: identity.caller,
                    device: identity.device,
                    headers: identity.headers,
                  },
                  // Promise adapters still use the caller headers and principal from this carrier.
                  // effect-edge: als-crossing
                  () => Effect.runPromiseExitWith(services)(run, { signal }),
                ),
              ).pipe(Effect.flatMap((exit) => exit)),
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
        return identity.setCookie
          ? HttpServerResponse.setHeader(shared, "set-cookie", identity.setCookie)
          : shared;
      }).pipe(
        // Node socket closure must interrupt the handler or its Promise adapter.
        Effect.interruptible,
      ),
    { global: true },
  );
