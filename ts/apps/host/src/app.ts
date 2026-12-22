import { NodeHttpClient, NodeHttpServerRequest, NodeServices } from "@effect/platform-node";
import { FamiliesReader, type FamiliesReaderPorts } from "@pe/families-host";
import { catalogWorkSpecs } from "./catalog-work-actions.ts";
import { serviceCredentials } from "@pe/host-contracts/node/service-credentials";

import {
  HOST_CONTEXT_HEADER,
  HOST_RUNTIME_SERVICE_HEADER,
  HOST_RUNTIME_SERVICE_QUERY,
  hostProcessIdentity,
  PE_SIGN_IN_PATH,
} from "@pe/host-contracts/contracts";
import { credentialRegistry } from "@pe/host-contracts/credential-read";
import { parsePeRevitEnvelope } from "@pe/host-contracts/node/pe-revit-cli";
import { productScratchPath } from "@pe/host-contracts/node/service-identity";

import {
  AuthorityDb,
  CacheDb,
  CheckpointHistory,
  identify,
  writer,
  makeSharedInProcDoor,
  PrincipalVerifier,
  Refused,
  RequestIdentity,
  RevitFleet,
  RevitRead,
  RunRegistry,
  WorkRead,
  WorkRoutes,
  WorkWrite,
  type CoreDb,
  type InProcDoor,
  type RequestIdentityValue,
} from "@pe/host-core";
import { cacheKv } from "@pe/host-core/cache";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { firmRootPath, HomeFiles } from "@pe/host-internal/home-files";
import { createRouteRegistrations } from "./catalog/routes.ts";
import { RouteWorkspace, type PeaRuntimeCapabilities } from "@pe/runtime";
import { observedNodeWebSocket } from "@pe/runtime/node-websocket";
import { and, eq } from "drizzle-orm";
import { Deferred, Effect, FiberSet, Layer, Option, Stream } from "effect";
import {
  Headers,
  HttpEffect,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse as Response,
} from "effect/http";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { freemem } from "node:os";
import { join } from "node:path";
import { adaptiveWork } from "./adaptive-work.ts";
import { makeCallRoute } from "./call-route.ts";
import { capturesRoute } from "./captures-route.ts";
import { requireHostMount } from "./command-registry.ts";
import type { DesktopHostServices } from "./compose.ts";
import { contentHomes, contentHomesFound, observeContentRoots } from "./content-roots.ts";
import { demoRoutes } from "./demo-owner.ts";
import { DesktopHostConfig, type DesktopHostConfigValue } from "./desktop-config.ts";
import { normalizePePath } from "./pe-path.ts";
import { historyHeaders } from "@pe/host-core/selection";
import { feedRoute, openHostFacts } from "./feed.ts";
import { fleetResolveSession, fleetRosterRow, readFleet } from "./fleet-helpers.ts";
import { makeFamiliesHeavyStore } from "./heavy-read-stores.ts";
import {
  adminShutdownRoute,
  adminWindowRoute,
  HostLifecycle,
  resolveHostVersion,
} from "./host-lifecycle.ts";
import { identityRefusal, refusalJson } from "./http-problems.ts";
import { getHostStatus } from "./local-ops.ts";
import { peRevitLaunchForConfig, runPeRevitCliWithConfig } from "./local/index.ts";
import { isDirectLoopback } from "./local/plugin-types.ts";
import { currentMachine } from "./machine.ts";
import { mcpRoute } from "./mcp-route.ts";
import { nativeReceiptsRoute } from "./native-receipts-route.ts";
import type { ActivityHistory } from "./activity.ts";
import { activityReader } from "./reads/shell-activity.ts";
import { RevitObservations, observeDocuments } from "./revit-observations.ts";
import { isNavigation, opsCatalogRoute, type SpaFallback } from "./ops-catalog.ts";
import {
  contextCallerOf,
  isAppPageFrame,
  loadOffItsPage,
  OPAQUE_ORIGIN,
  opaqueAdmitted,
  PAGE_LOAD_HEADER,
  PAGE_LOAD_QUERY,
  pageCors,
  pageLoadOf,
  pagePreflight,
} from "./page-identity.ts";
import { PAGE_LIBRARY_SOURCES } from "./page-library-sources.ts";
import { nativeViews } from "./page-native-view.ts";
import { pagesRoute } from "./pages-route.ts";
import { peApiErrorsLayer, type HostWork } from "./pe-routes.ts";
import { peRoutesLayer } from "./pe-services.ts";
import { productHomeReaders } from "./product-executors.generated.ts";
import type { DesktopReadRuntime } from "./reads/desktop-reads.ts";
import { historyRoutes } from "./reads/history-routes.ts";
import { ReceiptExport, type ReceiptExporter } from "./receipt-export.ts";
import { revitWindowCaptureRoute } from "./revit-window-capture.ts";
import { instancesReadingsRoute, makeSdkReadings, resolveStartProject } from "./session-route.ts";
import { settingsSchemaPath } from "./settings-schema.ts";
import { staticSpaLayer } from "./static-spa.ts";
import { servedWebStamp } from "./build-stamp.ts";
import { threadPointerPort } from "./thread-pointers.ts";
import { UpdateReader, type UpdateFact } from "./update-reader.ts";
import { makeInstalledUpdateReader, updateRoutes } from "./update-route.ts";

export { resolveWebRoot } from "./static-spa.ts";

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

const STATIC_PUBLIC_PATH =
  /^\/(?:assets\/|favicon\.ico$|manifest\.(?:json|webmanifest)$|robots\.txt$|[^/]+\.(?:ico|svg|png|webmanifest|txt)$)/i;
/** Exact host-served Page libraries (never a prefix wildcard over scratch Pages named `ui`). */
const PAGE_LIBRARY_PATHS = new Set(
  Object.keys(PAGE_LIBRARY_SOURCES).map((file) => `/pages/${file}`),
);
const isStaticPublicRead = (documentRead: boolean, pathname: string) =>
  documentRead && (STATIC_PUBLIC_PATH.test(pathname) || PAGE_LIBRARY_PATHS.has(pathname));

const readCookieValue = (cookieHeader: string | undefined, name: string): string | undefined => {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
};

const serviceControl = (path: string | undefined) =>
  path === hostProcessIdentity.shutdownPath || path === "/admin/window";

// HTTP and in-process requests cross the same boundary. Mixed operations check their decoded
// effect in the handler so exact retries can recover before a new Writer is required.
const transportAdmission = HttpRouter.middleware(
  (handler) =>
    Effect.gen(function* () {
      const req = yield* HttpServerRequest.HttpServerRequest;
      const identity = yield* RequestIdentity;
      const { caller } = identity;
      const path = normalizePePath(req.url);
      if (!path) return identityRefusal("route.invalid", "Invalid request path.", 400);
      const post = req.method === "POST";
      if (caller.kind === "service" || serviceControl(path)) {
        if (caller.kind !== "service" || !post || !serviceControl(path))
          return identityRefusal(
            "grant.context-cannot-hold",
            "This control requires the host service credential.",
            403,
          );
        return yield* handler;
      }
      // Native receipts and window capture enforce their own process and caller custody.
      if (post && (path === "/api/revit/receipts" || path === "/captures/revit-window"))
        return yield* handler;
      const reading =
        req.method === "GET" ||
        req.method === "HEAD" ||
        req.method === "OPTIONS" ||
        (post &&
          [
            "/pe/reads/value",
            "/pe/targets/resolve",
            "/pe/turn-element-names",
            "/family/readings",
            "/schedules/readings",
          ].includes(path));
      if (
        caller.kind === "anonymous" &&
        (!reading ||
          historyHeaders(req.headers).point ||
          /^\/pe\/(?:history|alternatives|builds|targets)(?:\/|$)/.test(path))
      )
        return identityRefusal("context.missing", "This request requires a caller context.", 401);
      // Updating the installed host is machine administration, like bootstrap alignment.
      if (
        post &&
        (path === "/host/update" || path === "/host/update/automatic") &&
        caller.kind !== "human"
      )
        return identityRefusal("human.only", "Updating this host requires its owner.", 403);
      if (
        reading ||
        (post &&
          (path === "/call" || path === "/pe/do" || /^\/pages\/[^/]+\/(call|act)$/.test(path)))
      )
        return yield* handler;
      const admission = yield* Effect.result(writer(identity));
      if (admission._tag === "Failure")
        return Response.jsonUnsafe(...refusalJson("permission", admission.failure));
      return yield* handler;
    }),
  { global: true },
);

/**
 * Core HTTP identity middleware over `@pe/host-core`'s `PrincipalVerifier` + `identify` + `RunRegistry`.
 * Enforces direct-loopback vs remote boundaries, T3 guest/rejected/client isolation, service-token
 * custody, host-minted caller context tokens, browser session cookie admission & re-admission,
 * sandboxed Page loads/CORS, and browser runtime service identity — providing `@pe/host-core`'s
 * `RequestIdentity` on every HTTP fiber with zero ALS.
 */
export const coreRequestIdentityMiddleware = (
  port: () => number,
  config: DesktopHostConfigValue,
  frontendOrigin: Effect.Effect<string | undefined>,
  webBuild?: string,
  peaActive?: () => boolean,
) => {
  const browserCookieName = `pe-browser-${config.serviceName}`;
  const mintedBrowserTokens = new Set<string>();
  return HttpRouter.middleware<{
    provides: RequestIdentity;
    requires: PrincipalVerifier | RunRegistry | HostLifecycle;
  }>()(
    (handler) =>
      Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        const verifier = yield* PrincipalVerifier;
        const lifecycle = yield* HostLifecycle;
        const raw = rawNodeRequest(req);
        const boundPort = port();
        const peerAddress = Option.getOrUndefined(req.remoteAddress) ?? raw?.socket?.remoteAddress;
        let flatHeaders = req.headers;
        const directLoopback = isDirectLoopback(flatHeaders, peerAddress, boundPort);
        const via = directLoopback ? "local" : "tailnet";
        const url = new URL(req.originalUrl, `http://127.0.0.1:${boundPort || 80}`);
        const pathname = url.pathname;
        const origin = flatHeaders.origin;
        const browser = origin !== undefined || flatHeaders["sec-fetch-site"] !== undefined;
        const documentRead = req.method === "GET" || req.method === "HEAD";
        const destination = flatHeaders["sec-fetch-dest"];
        const pageDocument = documentRead && /^\/pages\/[^/]+\/(?:.*\.html)?$/i.test(pathname);
        const navigation = (req.method === "GET" || pageDocument) && isNavigation(req);

        const expectedService = flatHeaders[HOST_RUNTIME_SERVICE_HEADER];
        const queryService = url.searchParams.get(HOST_RUNTIME_SERVICE_QUERY);
        for (const service of [
          expectedService,
          ...url.searchParams.getAll(HOST_RUNTIME_SERVICE_QUERY),
        ])
          if (service !== undefined && service !== config.serviceName)
            return identityRefusal(
              "runtime.owner-mismatch",
              `This host serves '${config.serviceName}', not '${service}'.`,
              403,
            );

        const path = req.url.split("?", 1)[0];
        const serviceAdmin =
          directLoopback && !browser && req.method === "POST" && serviceControl(path);
        const health =
          directLoopback &&
          !browser &&
          req.method === "GET" &&
          path === hostProcessIdentity.healthPath;
        // The installed SDK still sends its service header on health. Discard it before verification.
        if (flatHeaders["x-pe-service-token"] !== undefined && !serviceAdmin) {
          if (!health)
            return identityRefusal(
              "grant.context-cannot-hold",
              "Service credentials require a local service control.",
              403,
            );
          flatHeaders = Headers.remove(flatHeaders, "x-pe-service-token");
        }
        const next =
          flatHeaders === req.headers
            ? handler
            : Effect.provideService(
                handler,
                HttpServerRequest.HttpServerRequest,
                req.modify({ headers: flatHeaders }),
              );

        // Sandboxed Page preflight (ADR 0062).
        if (directLoopback && req.method === "OPTIONS" && origin === OPAQUE_ORIGIN) {
          return Response.empty({ status: 204, headers: pagePreflight });
        }

        // T3 thread bearer rules (only honored on direct loopback and never from a browser).
        const hasBearer = /^Bearer\s+\S+/i.test(flatHeaders.authorization ?? "");
        if (hasBearer) {
          if (!directLoopback) {
            return identityRefusal(
              "identity.local-only",
              "A T3 thread bearer is honored only on the loopback.",
              403,
            );
          }
          if (browser) {
            return identityRefusal(
              "context.unknown",
              "A browser request cannot present a T3 thread bearer.",
              403,
            );
          }
        }

        const webReq = new Request(url, { method: req.method, headers: flatHeaders });
        const verified = yield* verifier.verify(webReq, via);

        // Rejected credentials or Guest Share visitors are denied on EVERY Pe surface (S1).
        if (verified.kind === "rejected") {
          if (hasBearer) {
            return identityRefusal(
              "context.unknown",
              "T3 does not know this bearer, or its thread ended.",
              401,
            );
          }
          if (directLoopback && navigation) {
            return Response.empty({
              status: 303,
              headers: {
                location: `${PE_SIGN_IN_PATH}?next=${encodeURIComponent(`${pathname}${url.search}`)}`,
                "cache-control": "no-store",
              },
            });
          }
          return identityRefusal("identity.host", "Credential rejected.", 403);
        }
        if (
          (verified.kind === "person" && verified.role === "guest") ||
          (verified.kind === "agent" && verified.initiator === "guest")
        ) {
          return identityRefusal("identity.host", "Guest Share has no Pe access.", 403);
        }

        if (health && peaActive?.())
          yield* HttpEffect.appendPreResponseHandler((_request, response) =>
            Effect.succeed(
              response.status === 200
                ? Response.setHeader(response, "x-pe-active-run", "1")
                : response,
            ),
          );

        // Non-loopback requests with no authenticated T3 principal are refused 401 (L4).
        if (!directLoopback && verified.kind === "absent") {
          return identityRefusal("identity.required", "Authentication required.", 401);
        }

        // Admin doors are strictly local-loopback only (remote owner is never promoted to local).
        if (!directLoopback && pathname.startsWith("/admin/")) {
          return identityRefusal(
            "identity.local-only",
            "This control is available only on the local loopback authority.",
            403,
          );
        }

        // Read-only paired client sessions never open an MCP session.
        if (
          verified.kind === "person" &&
          verified.role === "client" &&
          (pathname === "/pe/mcp" || pathname.startsWith("/pe/mcp/"))
        ) {
          return identityRefusal(
            "identity.host",
            "A client session reads Pe; it cannot open an MCP session.",
            403,
          );
        }

        // A pre-claim shutdown must not wait on the very claim it is retiring.
        if (serviceAdmin) {
          const presentedServiceToken = flatHeaders["x-pe-service-token"];
          const polled = yield* Deferred.poll(lifecycle.handle);
          const claimed =
            polled._tag === "Some"
              ? yield* Effect.exit(polled.value).pipe(
                  Effect.map((e) => (e._tag === "Success" ? e.value : undefined)),
                )
              : undefined;
          const tokenMatches =
            presentedServiceToken !== undefined &&
            claimed !== undefined &&
            serviceCredentials.authorizeShutdownFor(claimed)(flatHeaders, undefined);
          const preClaimShutdown =
            pathname === "/admin/shutdown" &&
            presentedServiceToken === undefined &&
            claimed === undefined &&
            (verified.kind === "absent" ||
              (verified.kind === "person" && verified.role === "owner"));
          if (tokenMatches || preClaimShutdown) {
            const serviceId: RequestIdentityValue = {
              requestId: randomUUID(),
              caller: { kind: "service", service: config.serviceName },
              readOnly: false,
            };
            return yield* Effect.provideService(next, RequestIdentity, serviceId);
          }
          if (presentedServiceToken !== undefined)
            return identityRefusal("identity.host", "Service credential rejected.", 403);
        }

        // Direct-loopback host-minted caller context token (`x-pe-context`, CLI / Page door).
        const presentedContext = flatHeaders[HOST_CONTEXT_HEADER];
        if (presentedContext !== undefined) {
          if (
            browser ||
            !directLoopback ||
            verified.kind === "agent" ||
            (verified.kind === "person" && (verified.role !== "owner" || verified.device))
          ) {
            return identityRefusal(
              "context.unknown",
              "A browser or remote request cannot present a caller context.",
              403,
            );
          }
          const ctxCaller = contextCallerOf(presentedContext);
          if (!ctxCaller) {
            return identityRefusal(
              "context.unknown",
              "This host never minted that caller context.",
              403,
            );
          }
          const ctxId: RequestIdentityValue = {
            requestId: randomUUID(),
            caller: ctxCaller,
            readOnly: false,
          };
          return yield* Effect.provideService(next, RequestIdentity, ctxId);
        }

        // Sandboxed Page opaque-origin requests (ADR 0062).
        if (directLoopback && origin === OPAQUE_ORIGIN) {
          const loadToken =
            credentialRegistry.find(flatHeaders[PAGE_LOAD_HEADER]) ??
            credentialRegistry.find(url.searchParams.get(PAGE_LOAD_QUERY) ?? undefined);
          const load = pageLoadOf(loadToken);
          if (load) {
            const pageCaller = {
              kind: "page" as const,
              page: load.page,
              load: {
                document: load.target,
                expiresAt: load.issuedAt + load.lifetimeMs,
                ...(load.view && { view: load.view }),
              },
            };
            const offPage = loadOffItsPage(pageCaller, pathname);
            if (offPage) {
              return Response.setHeaders(
                identityRefusal("page.use-page-door", offPage, 403),
                pageCors,
              );
            }
            const pageId: RequestIdentityValue = {
              requestId: randomUUID(),
              caller: pageCaller,
              readOnly: load.readOnly,
            };
            const response = yield* Effect.provideService(next, RequestIdentity, pageId);
            return Response.setHeaders(response, pageCors);
          }
          if (!opaqueAdmitted(flatHeaders, req.originalUrl, req.method)) {
            return identityRefusal("identity.origin", "Unadmitted opaque origin.", 403);
          }
          const anonPageId: RequestIdentityValue = {
            requestId: randomUUID(),
            caller: { kind: "anonymous" },
            readOnly: true,
          };
          const response = yield* Effect.provideService(next, RequestIdentity, anonPageId);
          return Response.setHeaders(response, pageCors);
        }

        // Direct-loopback browser origin & runtime service identity checks.
        if (directLoopback && browser) {
          const allowedFrontend = yield* frontendOrigin;
          if (!documentRead && flatHeaders["sec-fetch-site"] === "cross-site")
            return identityRefusal(
              "identity.origin",
              "Cross-site requests cannot change this host.",
              403,
            );
          const expectedHostOrigin = `http://127.0.0.1:${boundPort}`;
          if (origin !== undefined && origin !== expectedHostOrigin && origin !== allowedFrontend) {
            return identityRefusal(
              "identity.origin",
              "Origin is not this host or its recorded checkout frontend.",
              403,
            );
          }
          // An open tab can outlive the host that served it. Report the installed
          // build even on deleted routes, and refuse stale writes before dispatch.
          const pageBuild = flatHeaders["x-pe-web-build"];
          if (webBuild && pageBuild !== undefined) {
            yield* HttpEffect.appendPreResponseHandler((_request, response) =>
              Effect.succeed(Response.setHeader(response, "x-pe-web-build", webBuild)),
            );
            if (!documentRead && req.method !== "OPTIONS" && pageBuild !== webBuild)
              return identityRefusal("context.missing", "Reload to use the updated Pe.Tools.", 403);
          }
          const staticResource = isStaticPublicRead(documentRead, pathname);
          if (
            !navigation &&
            !staticResource &&
            expectedService === undefined &&
            queryService === null
          ) {
            return identityRefusal(
              "runtime.owner-missing",
              "Browser API requests require their original runtime service identity.",
              403,
            );
          }
        }

        // Own-origin browser navigation mints a host-scoped browser session cookie (ADR 0062 / readmit).
        const isClientReadOnly = verified.kind === "person" && verified.role === "client";
        const isPea = verified.kind === "agent";
        const ownNavigation =
          directLoopback &&
          navigation &&
          ["same-origin", "none", undefined].includes(flatHeaders["sec-fetch-site"]);
        const maybeSetBrowserCookie = (res: Response.HttpServerResponse) => {
          if (!isPea && !isClientReadOnly && ownNavigation && !pathname.startsWith("/pages")) {
            const existing = readCookieValue(flatHeaders.cookie, browserCookieName);
            const token =
              existing && mintedBrowserTokens.has(existing)
                ? existing
                : randomBytes(32).toString("base64url");
            mintedBrowserTokens.add(token);
            return Response.setHeader(
              res,
              "set-cookie",
              `${browserCookieName}=${token}; Path=/; HttpOnly; SameSite=Strict`,
            );
          }
          return res;
        };

        // The local browser reads a receipt as the same person who submitted it. A stale
        // session on a write asks the tab to re-admit through its hidden frame.
        const cookieRequest = pageDocument
          ? isAppPageFrame(flatHeaders["sec-fetch-site"], destination)
          : !(
              documentRead &&
              (isNavigation(req) || destination === "document" || destination === "iframe")
            );
        const cookieToken = readCookieValue(flatHeaders.cookie, browserCookieName);
        if (
          directLoopback &&
          browser &&
          cookieRequest &&
          !isStaticPublicRead(documentRead, pathname) &&
          !isPea &&
          !isClientReadOnly &&
          req.method !== "OPTIONS"
        ) {
          if (
            req.method !== "GET" &&
            req.method !== "HEAD" &&
            cookieToken !== undefined &&
            !mintedBrowserTokens.has(cookieToken)
          ) {
            return identityRefusal(
              "context.missing",
              "Browser session cookie is no longer valid on this host.",
              403,
            );
          }
          if (
            cookieToken !== undefined &&
            mintedBrowserTokens.has(cookieToken) &&
            !(verified.kind === "person" && verified.device)
          ) {
            const browserHuman: RequestIdentityValue = {
              requestId: randomUUID(),
              caller: { kind: "human", via: "local" },
              readOnly: false,
            };
            return yield* Effect.provideService(next, RequestIdentity, browserHuman);
          }
        }

        const identified = yield* Effect.result(identify(verified, randomUUID(), via));
        if (identified._tag === "Failure") {
          return identityRefusal(
            identified.failure.problem,
            identified.failure.message,
            identified.failure.status,
          );
        }
        return maybeSetBrowserCookie(
          yield* Effect.provideService(next, RequestIdentity, identified.success),
        );
      }),
    { global: true },
  );
};

// Live settings authoring schema, straight from the connected Revit session via `@pe/host-core` `RevitRead`.
// Never persisted: value-domain samples inside are derived from the open document.
const settingsSchemaRoute = HttpRouter.add(
  ...requireHostMount("GET", "/schemas/settings/*", "Reading").address,
  (req) =>
    Effect.gen(function* () {
      const schemaUrl = settingsSchemaPath(req.url);
      if (!schemaUrl)
        return Response.jsonUnsafe({ error: `No schema at ${req.url}` }, { status: 404 });
      const fleet = yield* RevitFleet;
      const revitRead = yield* RevitRead;
      const roster = yield* fleet.roster;
      const activeDoc = roster.documents.find((d) => d.isActive) ?? roster.documents[0];
      const target = activeDoc
        ? ({ kind: "document", key: activeDoc.act.key, fence: activeDoc.act.fence } as const)
        : roster.sessions[0]
          ? ({ kind: "session", session: roster.sessions[0].sessionId } as const)
          : ({ kind: "host" } as const);
      const result = yield* Effect.result(
        revitRead
          .native("settings.schema", { via: null, request: { schemaUrl }, target })
          .pipe(Effect.provide(FeedDepsNoopLayer)),
      );
      if (result._tag === "Failure")
        return Response.jsonUnsafe(
          { error: String(result.failure.message ?? result.failure) },
          { status: result.failure.status },
        );
      const value = result.success.body;
      const schemaJson =
        value && typeof value === "object" && "schemaJson" in value ? value.schemaJson : undefined;
      if (typeof schemaJson !== "string" || !schemaJson)
        return Response.jsonUnsafe({ error: `No schema at ${schemaUrl}` }, { status: 404 });
      return Response.text(schemaJson, {
        headers: { "content-type": "application/json", "cache-control": "no-cache" },
      });
    }),
);

export const hostStatusRoute = HttpRouter.add(
  ...requireHostMount("GET", hostProcessIdentity.healthPath, "Reading").address,
  () =>
    Effect.gen(function* () {
      const fleet = yield* RevitFleet;
      const roster = yield* fleet.roster;
      return yield* Response.json(
        yield* getHostStatus(
          {
            connected: roster.sessions.length > 0,
            runtimeMatch: roster.complete ? "verified" : "unknown",
          },
          undefined,
          null,
          contentHomesFound(),
        ),
      );
    }),
);

/** Live Revit bridge event stream over WebSocket (`/pe/bridge`), backed by `@pe/host-core` `RevitFleet`. */
const bridgeWsRoute = HttpRouter.add(
  ...requireHostMount("GET", "/pe/bridge", "Reading").address,
  (req) =>
    Effect.gen(function* () {
      const fleet = yield* RevitFleet;
      const socket = yield* req.upgrade;
      const { pull } = yield* socket.reader;
      const wsWriter = yield* socket.writer;
      const roster = yield* fleet.roster;
      yield* wsWriter.write(JSON.stringify({ type: "bridge.snapshot", sessions: roster.sessions }));
      yield* Effect.forkScoped(
        Stream.runForEach(fleet.events, (event) =>
          wsWriter.write(JSON.stringify({ type: "bridge.event", event })),
        ).pipe(Effect.ignore),
      );
      yield* Effect.forever(
        pull.pipe(
          Effect.flatMap((chunks) =>
            Effect.forEach(chunks, (chunk) => {
              const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
              try {
                const msg = JSON.parse(text) as { type?: unknown };
                if (msg?.type === "ping") return wsWriter.write(JSON.stringify({ type: "pong" }));
              } catch {
                // Ignore malformed client frames.
              }
              return Effect.void;
            }),
          ),
        ),
      ).pipe(Effect.ignore);
      return Response.empty();
    }).pipe(
      Effect.scoped,
      Effect.catch(() => Effect.succeed(Response.empty({ status: 400 }))),
    ),
);

const noRevitHostStatusRoute = HttpRouter.add(
  ...requireHostMount("GET", hostProcessIdentity.healthPath, "Reading").address,
  () =>
    Effect.flatMap(
      getHostStatus({ connected: false }, { revit: false }, null, contentHomesFound()),
      Response.json,
    ),
);

const emptyNotFound = Effect.succeed(Response.empty({ status: 404 }));

const noRevitBoundary = () =>
  Layer.mergeAll(
    HttpRouter.add(
      ...requireHostMount("*", "/schemas/settings/*", "Reading").address,
      emptyNotFound,
    ),
    HttpRouter.add(...requireHostMount("*", "/host/install", "Reading").address, emptyNotFound),
  );

// Installed-version readout for the web release chip. The installed layout is fixed (no receipt,
// no pointer), so the only truth about "which release is this" is the version baked into this
// bundle at pack time.
const hostInstallRoute = HttpRouter.add(
  ...requireHostMount("GET", "/host/install", "Reading").address,
  () =>
    Effect.gen(function* () {
      const config = yield* DesktopHostConfig;
      const installed = config.lane === "installed";
      return Response.jsonUnsafe({
        installed,
        releaseVersion: installed ? resolveHostVersion() : null,
      });
    }),
);

export const RevitBridgeSocket = observedNodeWebSocket("Revit bridge", "127.0.0.1");

interface PeAppOptions {
  /** Immutable desktop host configuration (resolved explicitly at boot). */
  readonly config: DesktopHostConfigValue;
  readonly coreLayer: Layer.Layer<DesktopHostServices>;
  /** Per-host late-bound read runtime shared between `desktopHostLayer` and `peRoutesLayer`. */
  readonly readRuntime?: DesktopReadRuntime;
  readonly capabilities: PeaRuntimeCapabilities;
  /** Browser origin of the separately owned dev frontend. API requests stay here. */
  readonly webUrl?: Deferred.Deferred<string>;
  /** Boot-scoped shutdown latch + service token, injected by the launch root. */
  readonly lifecycle: HostLifecycle["Service"];
  readonly updateReader?: UpdateReader["Service"];
  /** Whether a Pea turn is live; absent, automatic updates never apply (fail closed). */
  readonly peaActive?: () => boolean;
  /** The spine's intake for update facts, handed to the reader this app builds. */
  readonly updateFact?: (fact: UpdateFact) => void;
  /**
   * The launch root's exporter, so the boot record and update facts share it with the routes; a
   * composition without one builds its own `ReceiptExport` layer for this app's scope.
   */
  readonly receipts?: ReceiptExporter;
  readonly activity?: ActivityHistory;
  /** Built SPA directory, or null to skip static serving (dev/vite). */
  readonly webRoot: string | null;
  /** Route registrations for the host-owned route surface; tests inject their own. */
  readonly routeRegistrations?: typeof createRouteRegistrations;
}

/**
 * Pe Host router and services used by the single-server
 * T3 plugin (`plugin.ts`). The plugin supplies its scoped core services to the HTTP router
 * and to the in-process MCP and Page request handlers.
 */
export function makePeAppLayer(options: PeAppOptions, port: () => number) {
  const ReceiptsLive = options.receipts
    ? Layer.succeed(ReceiptExport, options.receipts)
    : ReceiptExport.layer({ host: null, web: null });
  const UpdateLive = Layer.succeed(
    UpdateReader,
    options.updateReader ?? makeInstalledUpdateReader(options.updateFact),
  );
  const webUrl = options.webUrl;
  // The dev frontend's URL settles after the layer is built.
  const frontendOrigin = webUrl
    ? Deferred.poll(webUrl).pipe(
        Effect.flatMap(
          Option.match({ onNone: () => Effect.succeed(undefined), onSome: (url) => url }),
        ),
      )
    : Effect.succeed(undefined);

  const webRoot = options.webRoot;
  const spa: SpaFallback = webUrl
    ? (req) => Effect.map(Deferred.await(webUrl), (url) => Response.redirect(url + req.url))
    : webRoot
      ? () =>
          Effect.sync(() =>
            Response.setHeader(
              Response.html(readFileSync(join(webRoot, "index.html"), "utf8")),
              "cache-control",
              "no-cache",
            ),
          )
      : () => emptyNotFound;
  const revit = options.capabilities.revit;
  const views = nativeViews();
  const baseUrl = () => `http://127.0.0.1:${port()}`;

  const readRuntime: DesktopReadRuntime = options.readRuntime ?? {};
  const identity = coreRequestIdentityMiddleware(
    port,
    options.config,
    frontendOrigin,
    options.config.lane === "installed" ? servedWebStamp?.build : undefined,
    options.peaActive,
  );

  // Build ONE shared inner router (everything except `/pe/mcp`), with ONE `RouteWorkspace`, ONE
  // `ThreadPointerPort`, ONE `transportAdmission`, and ONE `peRoutesLayer` (zero double-build
  // and zero loopback HTTP — P-062, P-067, P-070, P-072).
  let liveInProc: InProcDoor | undefined;
  const inProcProxy: InProcDoor = {
    handle: (request, id) => {
      if (!liveInProc) return Promise.reject(new TypeError("The in-process Pe door is not ready."));
      return liveInProc.handle(request, id);
    },
    fetch: (id) => (input, init) => {
      if (!liveInProc) return Promise.reject(new TypeError("The in-process Pe door is not ready."));
      return liveInProc.fetch(id)(input, init);
    },
    client: (id) => {
      if (!liveInProc) throw new TypeError("The in-process Pe door is not ready.");
      return liveInProc.client(id);
    },
  };

  const AppRoutes = Layer.unwrap(
    Effect.gen(function* () {
      const facts = yield* openHostFacts((yield* ReceiptExport).actionCursor);
      readRuntime.shellActivity = activityReader(yield* AuthorityDb, facts, options.activity);
      const observations = new RevitObservations(facts, options.activity);
      if (revit) yield* observeDocuments(observations);
      const history = yield* CheckpointHistory;
      const callbacks = yield* FiberSet.make();
      const runCallback = yield* FiberSet.runtimePromise(callbacks)<RevitFleet | RevitRead>();
      const registrations = [
        ...(options.routeRegistrations ?? createRouteRegistrations)(runCallback),
        // Route-free catalog owners: Work with no Page (ADR 0030 rule 2). Pea's doors list them like any Work.
        ...Object.values(catalogWorkSpecs).map((spec) => ({ spec })),
      ];
      const workspace = new RouteWorkspace({
        registrations,
        workRead: yield* WorkRead,
        workWrite: yield* WorkWrite,
        workRoutes: yield* WorkRoutes,
        run: runCallback,
      });
      yield* Effect.promise(() => workspace.ready);
      const pointers = threadPointerPort();
      const hostWork: HostWork = { workspace, registrations, pointers };

      const { routes: callRoutes, owners: callOwners } = yield* makeCallRoute({
        origin: baseUrl,
        readRuntime,
        workspace,
        pointers,
        families: revit ? yield* FamiliesReader : undefined,
      });
      const sdkReadings = yield* makeSdkReadings(currentMachine);
      const instancesRead = revit
        ? sdkReadings
        : () =>
            Effect.fail(
              new Refused({
                problem: "revit.unavailable",
                status: 503,
                message: "Revit unavailable.",
              }),
            );
      const revitRoutes = revit
        ? Layer.mergeAll(
            settingsSchemaRoute,
            hostStatusRoute,
            hostInstallRoute,
            instancesReadingsRoute(sdkReadings),
          )
        : Layer.merge(noRevitBoundary(), noRevitHostStatusRoute);

      const innerRoutes = Layer.mergeAll(
        revitRoutes,
        callRoutes,
        bridgeWsRoute,
        opsCatalogRoute(spa),
        capturesRoute,
        ...(revit ? [revitWindowCaptureRoute] : []),
        historyRoutes(history),
        feedRoute(facts),
        adminShutdownRoute,
        adminWindowRoute(inProcProxy),
        ...(revit ? [nativeReceiptsRoute(observations)] : []),
        updateRoutes,
        peRoutesLayer(
          facts,
          sdkReadings({ kind: "sdk", read: "recents" }),
          hostWork,
          readRuntime,
          callOwners,
          instancesRead,
          options.peaActive,
        ),
        demoRoutes(),
        pagesRoute(undefined, undefined, frontendOrigin, views, inProcProxy),
        webUrl
          ? HttpRouter.add(...requireHostMount("GET", "/*", "Reading").address, (req) =>
              isNavigation(req) ? spa(req) : emptyNotFound,
            )
          : staticSpaLayer(options.webRoot),
        transportAdmission,
        peApiErrorsLayer,
      );
      const { door: inProc, httpApp } = yield* makeSharedInProcDoor(innerRoutes);
      liveInProc = inProc;
      return Layer.mergeAll(
        mcpRoute(inProc),
        HttpRouter.add("*", "/", httpApp),
        HttpRouter.add("*", "/*", httpApp),
      );
    }),
  );

  const routes = Layer.mergeAll(AppRoutes, peApiErrorsLayer).pipe(Layer.provide(identity));

  const core = options.coreLayer;
  const homeFilesLayer = HomeFiles.layer({
    firm: firmRootPath,
    homes: contentHomes,
    observeHomes: observeContentRoots,
    readers: productHomeReaders,
  });
  const baseServices = Layer.mergeAll(
    core,
    NodeHttpClient.layerUndici,
    Layer.succeed(HostLifecycle, options.lifecycle),
    UpdateLive,
    homeFilesLayer,
    ReceiptsLive.pipe(Layer.provide(core)),
    NodeServices.layer,
  );
  const services = familiesReaderLayer.pipe(Layer.provideMerge(baseServices));
  return { routes, services, inProc: inProcProxy };
}

const familiesReaderLayer = FamiliesReader.layer(
  Effect.gen(function* () {
    const config = yield* DesktopHostConfig;
    const cacheDb = yield* CacheDb;
    const launch = peRevitLaunchForConfig(config);
    const scratch = productScratchPath(config.rootPath);
    const timingKey = { ns: "families", key: "read-costs" };
    const readCosts = (db: CoreDb) =>
      db
        .select({ value: cacheKv.value })
        .from(cacheKv)
        .where(and(eq(cacheKv.ns, timingKey.ns), eq(cacheKv.key, timingKey.key)))
        .get()?.value;

    return {
      store: makeFamiliesHeavyStore,
      documentRow: fleetRosterRow,
      readNative: readFleet,
      workerDocument: (fleet, sdkSession, openId) =>
        fleetResolveSession(fleet, { session: { id: sdkSession } }).pipe(
          Effect.map((attached) => {
            const matches = attached.documents.filter((doc) => doc.act.fence.openId === openId);
            const match = matches.length === 1 ? matches[0] : undefined;
            return match
              ? { session: attached.sessionId, key: match.act.key, fence: match.act.fence }
              : undefined;
          }),
          Effect.orElseSucceed(() => undefined),
        ),
      sdk: <T>(args: string[]) =>
        runPeRevitCliWithConfig(config, args).pipe(
          Effect.flatMap((raw) =>
            Effect.try({
              try: () => {
                const envelope = parsePeRevitEnvelope<T>(raw, args, launch);
                if (envelope.exitCode !== 0)
                  throw Error(envelope.diagnostics.map((d) => `${d.code}: ${d.detail}`).join("; "));
                return envelope.result!;
              },
              catch: (error) => (error instanceof Error ? error : Error(String(error))),
            }),
          ),
        ),
      workerLaunch: {
        snapshot: config.lane === "dev",
        project: resolveStartProject(config.lane, config.sourceRoot),
      },
      scratch: async () => {
        await mkdir(scratch, { recursive: true });
        const folder = await mkdtemp(join(scratch, "families-"));
        return {
          copy: async (source, workerId) => {
            const file = join(folder, `${workerId}.rvt`);
            await copyFile(source, file);
            return file;
          },
          remove: () => rm(folder, { recursive: true, force: true }),
        };
      },
      canStartWorker: () => freemem() > 5 * 1024 ** 3,
      schedule: adaptiveWork,
      costs: {
        read: cacheDb.read(readCosts),
        update: (change) =>
          cacheDb.tx("families.read-costs", (tx) => {
            const value = change(readCosts(tx));
            tx.insert(cacheKv)
              .values({ ...timingKey, value })
              .onConflictDoUpdate({ target: [cacheKv.ns, cacheKv.key], set: { value } })
              .returning({ key: cacheKv.key })
              .get();
          }),
      },
    } satisfies FamiliesReaderPorts;
  }),
);
