import { FamiliesReader, type FamiliesReaderPorts } from "@pe/families-host";
import {
  NodeHttpClient,
  NodeHttpServer,
  NodeHttpServerRequest,
  NodeServices,
} from "@effect/platform-node";
import { catalogWorkSpecs, feedDep } from "@pe/host-contracts/agent";
import {
  HOST_CONTEXT_HEADER,
  HOST_RUNTIME_SERVICE_HEADER,
  HOST_RUNTIME_SERVICE_QUERY,
  hostProcessIdentity,
  PE_SIGN_IN_PATH,
} from "@pe/host-contracts/contracts";
import { findCredential } from "@pe/host-contracts/credential-read";
import { parsePeRevitEnvelope } from "@pe/host-contracts/node/pe-revit-cli";
import { productScratchPath } from "@pe/host-contracts/node/service-identity";
import { authorizeShutdownFor } from "@pe/host-contracts/node/service-credentials";
import { settingsSchemaPath } from "@pe/host-contracts/settings-schema";
import {
  CacheDb,
  CheckpointHistory,
  FactClock,
  identify,
  makeSharedInProcDoor,
  PrincipalVerifier,
  RequestIdentity,
  RevitFleet,
  RevitRead,
  RunRegistry,
  type CoreDb,
  type InProcDoor,
  type RequestIdentityValue,
} from "@pe/host-core";
import { cacheKv } from "@pe/host-core/cache";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { firmRootPath, HomeFiles } from "@pe/host-internal/home-files";
import { fleetRosterRow } from "@pe/host-internal/product";
import { peDbRouteDocumentStore, sharedPeDb } from "@pe/host-internal/sqlite";
import { hostLoadedFamilies, type HostCall } from "@pe/product-catalog/node/families-admission";
import { createRouteRegistrations } from "@pe/product-catalog/node/routes";
import { RouteWorkspace, type PeaRuntimeCapabilities } from "@pe/runtime";
import { observedNodeWebSocket } from "@pe/runtime/node-websocket";
import { and, eq } from "drizzle-orm";
import { Deferred, Effect, FiberSet, Layer, Option, Stream } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse as Response } from "effect/http";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, maxHeaderSize, type IncomingMessage, type Server } from "node:http";
import { freemem } from "node:os";
import { join } from "node:path";
import { adaptiveWork } from "./adaptive-work.ts";
import { prepareAgentDirectory } from "./agent-directory.ts";
import { makeCallRoute } from "./call-route.ts";
import { capturesRoute, PictureCaptureStore } from "./captures-route.ts";
import { ListenedAt } from "./claim-telemetry.ts";
import { requireHostMount } from "./command-registry.ts";
import { desktopHostLayer, type DesktopHostOptions, type DesktopHostServices } from "./compose.ts";
import { contentHomes, contentHomesFound, observeContentRoots } from "./content-roots.ts";
import { demoRoutes } from "./demo-owner.ts";
import {
  DesktopHostConfig,
  desktopPeDbPath,
  type DesktopHostConfigValue,
} from "./desktop-config.ts";
import { assertFresh, HostDocumentMarks } from "./document-marks.ts";
import { doorPermissionMiddleware } from "./door-permission.ts";
import { feedRoute } from "./feed.ts";
import { fleetResolveSession, readFleet } from "./fleet-helpers.ts";
import { refusalHeaders } from "./gateway-catalog.ts";
import { makeFamiliesHeavyStore } from "./heavy-read-stores.ts";
import {
  adminShutdownRoute,
  adminWindowRoute,
  HostLifecycle,
  resolveHostVersion,
  ServiceFileLive,
} from "./host-lifecycle.ts";
import { peRoutesLayer } from "./host-program.ts";
import { getHostStatus, listBridgeSessions } from "./local-ops.ts";
import { peRevitLaunchForConfig, runPeRevitCliWithConfig } from "./local/index.ts";
import {
  isDirectLoopback,
  type T3McpSession,
  type T3PluginAuthResult,
  type T3RunLifecycleEvent,
} from "./local/plugin-types.ts";
import { currentMachine } from "./machine.ts";
import { mcpRoute } from "./mcp-route.ts";
import { nativeOutputLayer } from "./native-output.ts";
import { nativeReceiptsRoute } from "./native-receipts-route.ts";
import { isNavigation, opsCatalogRoute, type SpaFallback } from "./ops-catalog.ts";
import {
  contextCallerOf,
  loadOffItsPage,
  OPAQUE_ORIGIN,
  opaqueAdmitted,
  PAGE_LOAD_HEADER,
  PAGE_LOAD_QUERY,
  pageCors,
  pageLoadOf,
  pagePreflight,
} from "./page-identity.ts";
import { nativeViews } from "./page-native-view.ts";
import { peApiErrorsLayer, type HostWork } from "./pe-routes.ts";
import { pagesRoute } from "./pages-route.ts";
import { threadPointerPort } from "./thread-pointers.ts";
import type { DesktopReadRuntime } from "./reads/desktop-reads.ts";
import { historyRoutes } from "./reads/history-routes.ts";
import { ReceiptExport, type ReceiptExporter } from "./receipt-export.ts";
import { logHttpResponse } from "./request-log.ts";
import { revitWindowCaptureRoute } from "./revit-window-capture.ts";
import { closeServerSockets, socketsClosedAfter } from "./server-teardown.ts";
import { instancesReadingsRoute, resolveStartProject } from "./session-route.ts";
import { staticSpaLayer } from "./static-spa.ts";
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

const readCookieValue = (cookieHeader: string | undefined, name: string): string | undefined => {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
};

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
  hasT3Auth: boolean,
  frontendOrigin: Effect.Effect<string | undefined>,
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
        const flatHeaders: Record<string, string | undefined> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (v !== undefined) flatHeaders[k.toLowerCase()] = v;
        }
        const directLoopback = isDirectLoopback(flatHeaders, peerAddress, boundPort);
        const via = directLoopback ? "local" : "tailnet";
        const url = new URL(req.originalUrl, `http://127.0.0.1:${boundPort || 80}`);
        const pathname = url.pathname;
        const origin = flatHeaders.origin;
        const browser = origin !== undefined || flatHeaders["sec-fetch-site"] !== undefined;
        const navigation = req.method === "GET" && isNavigation(req);

        // Sandboxed Page preflight (ADR 0062).
        if (directLoopback && req.method === "OPTIONS" && origin === OPAQUE_ORIGIN) {
          return Response.empty({ status: 204, headers: pagePreflight });
        }

        // T3 thread bearer rules (only honored on direct loopback and never from a browser).
        const hasBearer = /^Bearer\s+\S+/i.test(flatHeaders.authorization ?? "");
        if (hasBearer) {
          if (!directLoopback) {
            return Response.jsonUnsafe(
              {
                refusal: {
                  code: "identity.local-only",
                  detail: "A T3 thread bearer is honored only on the loopback.",
                },
              },
              { status: 403, headers: refusalHeaders("identity.local-only") },
            );
          }
          if (browser) {
            return Response.jsonUnsafe(
              {
                refusal: {
                  code: "context.unknown",
                  detail: "A browser request cannot present a T3 thread bearer.",
                },
              },
              { status: 403, headers: refusalHeaders("context.unknown") },
            );
          }
        }

        const headers = new Headers();
        for (const [k, v] of Object.entries(flatHeaders)) {
          if (v !== undefined) headers.set(k, v);
        }
        const webReq = new Request(url.toString(), { method: req.method, headers });
        const verified = yield* verifier.verify(webReq, via);

        // Rejected credentials or Guest Share visitors are denied on EVERY Pe surface (S1).
        if (verified.kind === "rejected") {
          if (hasBearer) {
            return Response.jsonUnsafe(
              {
                refusal: {
                  code: "context.unknown",
                  detail: "T3 does not know this bearer, or its thread ended.",
                },
              },
              { status: 401, headers: refusalHeaders("context.unknown") },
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
          return Response.jsonUnsafe(
            { refusal: { code: "identity.host", detail: "Credential rejected." } },
            { status: 403, headers: refusalHeaders("identity.host") },
          );
        }
        if (
          (verified.kind === "person" && verified.role === "guest") ||
          (verified.kind === "agent" && verified.initiator === "guest")
        ) {
          return Response.jsonUnsafe(
            { refusal: { code: "identity.host", detail: "Guest Share has no Pe access." } },
            { status: 403, headers: refusalHeaders("identity.host") },
          );
        }

        // Non-loopback requests with no authenticated T3 principal are refused 401 (L4).
        if (!directLoopback && verified.kind === "absent") {
          return Response.jsonUnsafe(
            { refusal: { code: "identity.required", detail: "Authentication required." } },
            { status: 401, headers: refusalHeaders("identity.required") },
          );
        }

        // Admin doors are strictly local-loopback only (remote owner is never promoted to local).
        if (!directLoopback && pathname.startsWith("/admin/")) {
          return Response.jsonUnsafe(
            {
              refusal: {
                code: "identity.local-only",
                detail: "This control is available only on the local loopback authority.",
              },
            },
            { status: 403, headers: refusalHeaders("identity.local-only") },
          );
        }

        // Read-only paired client sessions never open an MCP session.
        if (
          verified.kind === "person" &&
          verified.role === "client" &&
          (pathname === "/pe/mcp" || pathname.startsWith("/pe/mcp/"))
        ) {
          return Response.jsonUnsafe(
            {
              refusal: {
                code: "identity.host",
                detail: "A client session reads Pe; it cannot open an MCP session.",
              },
            },
            { status: 403, headers: refusalHeaders("identity.host") },
          );
        }

        // Direct-loopback service claim token (`x-pe-service-token`) strictly for `/admin/shutdown`
        // and `/admin/window` custody doors (P-062(d): never blanket authority on any other path).
        // Before `onListening` publishes the service claim (S2 + L5), direct-loopback non-browser
        // owner/unclaimed shutdown requests are admitted so startup shutdown never hangs.
        const isServiceAdminPath = pathname === "/admin/shutdown" || pathname === "/admin/window";
        const presentedServiceToken = flatHeaders["x-pe-service-token"];
        if (presentedServiceToken !== undefined && !isServiceAdminPath) {
          return Response.jsonUnsafe(
            {
              refusal: {
                code: "grant.context-cannot-hold",
                detail: "Service tokens are valid only on /admin/shutdown and /admin/window.",
              },
            },
            { status: 403, headers: refusalHeaders("grant.context-cannot-hold") },
          );
        }
        if (directLoopback && !browser && isServiceAdminPath) {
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
            authorizeShutdownFor(claimed)(flatHeaders, undefined);
          const preClaimShutdown =
            pathname === "/admin/shutdown" &&
            claimed === undefined &&
            (verified.kind === "absent" ||
              (verified.kind === "person" && verified.role === "owner"));
          if (tokenMatches || preClaimShutdown) {
            const serviceId: RequestIdentityValue = {
              requestId: randomUUID(),
              caller: { kind: "service", service: config.serviceName },
              readOnly: false,
            };
            return yield* Effect.provideService(handler, RequestIdentity, serviceId);
          }
        }

        // Direct-loopback host-minted caller context token (`x-pe-context`, CLI / Page door).
        const presentedContext = flatHeaders[HOST_CONTEXT_HEADER];
        if (presentedContext !== undefined) {
          if (browser || !directLoopback) {
            return Response.jsonUnsafe(
              {
                refusal: {
                  code: "context.unknown",
                  detail: "A browser or remote request cannot present a caller context.",
                },
              },
              { status: 403, headers: refusalHeaders("context.unknown") },
            );
          }
          const ctxCaller = contextCallerOf(presentedContext);
          if (!ctxCaller) {
            return Response.jsonUnsafe(
              {
                refusal: {
                  code: "context.unknown",
                  detail: "This host never minted that caller context.",
                },
              },
              { status: 403, headers: refusalHeaders("context.unknown") },
            );
          }
          const ctxId: RequestIdentityValue = {
            requestId: randomUUID(),
            caller: ctxCaller,
            readOnly: false,
          };
          return yield* Effect.provideService(handler, RequestIdentity, ctxId);
        }

        // Sandboxed Page opaque-origin requests (ADR 0062).
        if (directLoopback && origin === OPAQUE_ORIGIN) {
          const loadToken =
            findCredential(flatHeaders[PAGE_LOAD_HEADER]) ??
            findCredential(url.searchParams.get(PAGE_LOAD_QUERY) ?? undefined);
          const load = pageLoadOf(loadToken);
          if (load) {
            const pageCaller = {
              kind: "page" as const,
              page: load.page,
              load: {
                ...(load.view?.surface === "revit-pane" && { id: load.id }),
                document: load.target,
                expiresAt: load.issuedAt + load.lifetimeMs,
                ...(load.view && { view: load.view }),
              },
            };
            const offPage = loadOffItsPage(pageCaller, pathname);
            if (offPage) {
              return Response.jsonUnsafe(
                { refusal: { code: "page.use-page-door", detail: offPage } },
                { status: 403, headers: { ...pageCors, ...refusalHeaders("page.use-page-door") } },
              );
            }
            const pageId: RequestIdentityValue = {
              requestId: randomUUID(),
              caller: pageCaller,
              readOnly: load.readOnly,
            };
            const response = yield* Effect.provideService(handler, RequestIdentity, pageId);
            return Response.setHeaders(response, pageCors);
          }
          if (!opaqueAdmitted(flatHeaders, req.originalUrl, req.method)) {
            return Response.jsonUnsafe(
              { refusal: { code: "identity.origin", detail: "Unadmitted opaque origin." } },
              { status: 403, headers: refusalHeaders("identity.origin") },
            );
          }
          const anonPageId: RequestIdentityValue = {
            requestId: randomUUID(),
            caller: { kind: "anonymous" },
            readOnly: true,
          };
          const response = yield* Effect.provideService(handler, RequestIdentity, anonPageId);
          return Response.setHeaders(response, pageCors);
        }

        // Runtime service identity check (applies to every caller, browser or CLI/Node).
        const expectedService = flatHeaders[HOST_RUNTIME_SERVICE_HEADER];
        const queryService = url.searchParams.get(HOST_RUNTIME_SERVICE_QUERY);
        if (expectedService !== undefined && expectedService !== config.serviceName) {
          return Response.jsonUnsafe(
            {
              refusal: {
                code: "runtime.owner-mismatch",
                detail: `This host serves '${config.serviceName}', not '${expectedService}'.`,
              },
            },
            { status: 403, headers: refusalHeaders("runtime.owner-mismatch") },
          );
        }
        if (queryService !== null && queryService !== config.serviceName) {
          return Response.jsonUnsafe(
            {
              refusal: {
                code: "runtime.owner-mismatch",
                detail: `This host serves '${config.serviceName}', not '${queryService}'.`,
              },
            },
            { status: 403, headers: refusalHeaders("runtime.owner-mismatch") },
          );
        }

        // Direct-loopback browser origin & runtime service identity checks.
        if (directLoopback && browser) {
          const allowedFrontend = yield* frontendOrigin;
          const expectedHostOrigin = `http://127.0.0.1:${boundPort}`;
          if (origin !== undefined && origin !== expectedHostOrigin && origin !== allowedFrontend) {
            return Response.jsonUnsafe(
              {
                refusal: {
                  code: "identity.origin",
                  detail: "Origin is not this host or its recorded checkout frontend.",
                },
              },
              { status: 403, headers: refusalHeaders("identity.origin") },
            );
          }
          const staticResource = STATIC_PUBLIC_PATH.test(pathname);
          if (
            !navigation &&
            !staticResource &&
            expectedService === undefined &&
            queryService === null
          ) {
            return Response.jsonUnsafe(
              {
                refusal: {
                  code: "runtime.owner-missing",
                  detail: "Browser API requests require their original runtime service identity.",
                },
              },
              { status: 403, headers: refusalHeaders("runtime.owner-missing") },
            );
          }
        }

        // Own-origin browser navigation mints a host-scoped browser session cookie (ADR 0062 / readmit).
        const isClientReadOnly = verified.kind === "person" && verified.role === "client";
        const isPea = verified.kind === "agent";
        const ownNavigation =
          navigation && ["same-origin", "none", undefined].includes(flatHeaders["sec-fetch-site"]);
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

        // Direct-loopback browser write/API cookie verification: a stale cookie from a stopped host
        // is refused `context.missing` so the tab re-admits via its hidden frame without reloading.
        const cookieToken = readCookieValue(flatHeaders.cookie, browserCookieName);
        if (
          directLoopback &&
          browser &&
          !navigation &&
          !STATIC_PUBLIC_PATH.test(pathname) &&
          !isPea &&
          !isClientReadOnly &&
          req.method !== "GET" &&
          req.method !== "HEAD" &&
          req.method !== "OPTIONS"
        ) {
          if (cookieToken !== undefined && !mintedBrowserTokens.has(cookieToken)) {
            return Response.jsonUnsafe(
              {
                refusal: {
                  code: "context.missing",
                  detail: "Browser session cookie is no longer valid on this host.",
                },
              },
              { status: 403, headers: refusalHeaders("context.missing") },
            );
          }
          if (cookieToken !== undefined && mintedBrowserTokens.has(cookieToken)) {
            const browserHuman: RequestIdentityValue = {
              requestId: randomUUID(),
              caller: { kind: "human", via: "local" },
              readOnly: false,
            };
            return yield* Effect.provideService(handler, RequestIdentity, browserHuman);
          }
        }

        // Standalone direct-loopback host (no T3 authenticateRequest mounted): local browser/loopback
        // with valid origin/service header acts as local human owner so standalone dev & boot-smoke work.
        if (
          directLoopback &&
          verified.kind === "absent" &&
          !hasT3Auth &&
          browser &&
          flatHeaders[HOST_RUNTIME_SERVICE_HEADER] === config.serviceName
        ) {
          const localHuman: RequestIdentityValue = {
            requestId: randomUUID(),
            caller: { kind: "human", via: "local" },
            readOnly: false,
          };
          return maybeSetBrowserCookie(
            yield* Effect.provideService(handler, RequestIdentity, localHuman),
          );
        }

        const identified = yield* Effect.result(identify(verified, randomUUID(), via));
        if (identified._tag === "Failure") {
          return Response.jsonUnsafe(
            {
              refusal: {
                code: identified.failure.problem,
                detail: identified.failure.message,
              },
            },
            {
              status: identified.failure.status,
              headers: refusalHeaders(identified.failure.problem),
            },
          );
        }
        return maybeSetBrowserCookie(
          yield* Effect.provideService(handler, RequestIdentity, identified.success),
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
          .native("settings.schema", { request: { schemaUrl }, target })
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

function makeRevitComposition(
  spa: SpaFallback = () => emptyNotFound,
  origin?: () => string,
  _frontendReady = Effect.succeed(true),
  hostWork?: Pick<HostWork, "workspace" | "pointers">,
) {
  return {
    routes: Layer.mergeAll(
      opsCatalogRoute(spa),
      settingsSchemaRoute,
      hostStatusRoute,
      hostInstallRoute,
      bridgeWsRoute,
      instancesReadingsRoute(currentMachine),
      Layer.unwrap(
        Effect.gen(function* () {
          const families = yield* FamiliesReader;
          return yield* makeCallRoute({
            origin,
            families,
            workspace: hostWork?.workspace,
            pointers: hostWork?.pointers,
          });
        }),
      ),
    ),
  };
}

export const RevitBridgeSocket = observedNodeWebSocket("Revit bridge", "127.0.0.1");

/**
 * Both source graphs stop listening and retire browser sockets before the platform's own
 * shutdown waits on them.
 */
const hostServerLayer = (server: Server, port: number) =>
  Layer.mergeAll(
    Layer.effectDiscard(Effect.addFinalizer(() => closeServerSockets(server))),
    // Built right after the platform layer below binds, so it is the true bind time.
    Layer.sync(ListenedAt, () => ({ ms: Math.round(process.uptime() * 1000) })),
  ).pipe(
    Layer.provideMerge(
      NodeHttpServer.layer(() => server, {
        host: "127.0.0.1",
        port,
        disablePreemptiveShutdown: true,
        websocket: { WebSocket: RevitBridgeSocket },
      }),
    ),
  );

export interface HttpLiveOptions {
  /** Immutable desktop host configuration (resolved explicitly at boot). */
  readonly config: DesktopHostConfigValue;
  /** Optional pre-built core+ports layer (used by `hostProgram` & `plugin.ts` for ONE boot graph). */
  readonly coreLayer?: Layer.Layer<DesktopHostServices>;
  /** Optional overrides when `makePeAppLayer` builds `desktopHostLayer(config, coreOptions)` itself. */
  readonly coreOptions?: DesktopHostOptions;
  /** Per-host late-bound read runtime shared between `desktopHostLayer` and `peRoutesLayer`. */
  readonly readRuntime?: DesktopReadRuntime;
  /** Preferred listen port (0 = ephemeral, used by the boundary test). */
  readonly port: number;
  readonly capabilities: PeaRuntimeCapabilities;
  /** Injected listener for socket lifecycle tests. */
  readonly nodeServer?: Server;
  /** Delegated auth callback from `T3PluginHost.authenticateRequest` when mounted as a plugin. */
  readonly authenticateRequest?: (req: IncomingMessage) => Promise<T3PluginAuthResult>;
  /** Delegated bearer resolution from `T3PluginHost.resolveMcpSession` when mounted as a plugin. */
  readonly resolveMcpSession?: (bearer: string) => Promise<T3McpSession | undefined>;
  /** Delegated run lifecycle subscription from `T3PluginHost.onRunLifecycle` when mounted as a plugin. */
  readonly onRunLifecycle?: (cb: (event: T3RunLifecycleEvent) => void) => void | (() => void);
  /** Browser origin of the separately owned dev frontend. API requests stay here. */
  readonly webUrl?: Deferred.Deferred<string>;
  /** Boot-scoped shutdown latch + service token, injected by the launch root. */
  readonly lifecycle: HostLifecycle["Service"];
  readonly updateReader?: UpdateReader["Service"];
  /** The spine's intake for update facts, handed to the reader this app builds. */
  readonly updateFact?: (fact: UpdateFact) => void;
  /**
   * The launch root's exporter, so the boot record and update facts share it with the routes; a
   * composition without one builds its own `ReceiptExport` layer for this app's scope.
   */
  readonly receipts?: ReceiptExporter;
  /** Built SPA directory, or null to skip static serving (dev/vite). */
  readonly webRoot: string | null;
  /** Route registrations for the host-owned route surface; tests inject their own. */
  readonly routeRegistrations?: Parameters<typeof peRoutesLayer>[0];
  /** Test sentinel for the complete Revit/SDK/proxy composition. */
  readonly revitCompositionFactory?: typeof makeRevitComposition;
}

/**
 * Shared Pe Host router + services graph used by BOTH standalone `makeHttpLive` and the single-server
 * T3 plugin (`plugin.ts`). Composes ONE `desktopHostLayer(config)` + in-process `makeInProcDoor`
 * for `/pe/mcp` and `pagesRoute` `live.forward` (zero loopback HTTP, zero ALS).
 */
export function makePeAppLayer(options: HttpLiveOptions, port: () => number) {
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
    Boolean(options.authenticateRequest),
    frontendOrigin,
  );

  // Build ONE shared inner router (everything except `/pe/mcp`), with ONE `RouteWorkspace`, ONE
  // `ThreadPointerPort`, ONE `doorPermissionMiddleware`, and ONE `peRoutesLayer` (zero double-build
  // and zero loopback HTTP — P-062, P-067, P-070, P-072).
  const AppRoutes = Layer.unwrap(
    Effect.gen(function* () {
      const history = yield* CheckpointHistory;
      const fleet = yield* RevitFleet;
      const revitRead = yield* RevitRead;
      const factClock = yield* FactClock;
      const callbacks = yield* FiberSet.make();
      const runCallback = yield* FiberSet.runtimePromise(callbacks)();
      const inProcHostCall: HostCall = (key, request, at) =>
        runCallback(
          Effect.gen(function* () {
            if (key === "bridge.sessions.list") {
              return (yield* listBridgeSessions(fleet.roster)) as never;
            }
            const roster = yield* fleet.roster;
            const doc = at?.documentKey
              ? roster.documents.find((entry) => entry.act.key === at.documentKey)
              : (roster.documents.find((entry) => entry.isActive) ?? roster.documents[0]);
            if (!doc) {
              throw Error(
                at?.documentKey ? `${at.documentKey} is not open` : "No open Revit document",
              );
            }
            const answer = yield* revitRead
              .native("revit.catalog.loaded-families", {
                request: (request ?? {}) as never,
                target: {
                  kind: "document",
                  key: doc.act.key,
                  fence: doc.act.fence,
                  session: doc.sessionId,
                },
              })
              .pipe(
                Effect.provide(FeedDepsNoopLayer),
                Effect.provideService(RequestIdentity, {
                  requestId: randomUUID(),
                  caller: { kind: "human", via: "local" },
                  readOnly: true,
                }),
              );
            return answer.body as never;
          }),
        );
      const registrations = [
        ...(options.routeRegistrations ?? createRouteRegistrations)({
          loadedFamilies: hostLoadedFamilies(undefined, inProcHostCall),
        }),
        // Route-free catalog owners: Work with no Page (ADR 0030 rule 2). Pea's doors list them like any Work.
        ...Object.values(catalogWorkSpecs).map((spec) => ({ spec })),
      ];
      const workStore = peDbRouteDocumentStore(
        () => sharedPeDb(desktopPeDbPath(options.config)),
        Date.now,
        (targetKey, seq) => {
          try {
            factClock.commitSync(feedDep.work(targetKey), seq);
          } catch {
            // Ignore unspellable route keys.
          }
        },
      );
      const workspace = new RouteWorkspace({
        registrations,
        store: workStore,
        publicationActor: () => ({ kind: "human", via: "local" }),
      });
      yield* Effect.promise(() => workspace.ready);
      const pointers = threadPointerPort();
      const hostWork: HostWork = { workspace, registrations, pointers };

      const composition = revit
        ? (options.revitCompositionFactory ?? makeRevitComposition)(
            spa,
            baseUrl,
            webUrl ? Deferred.isDone(webUrl) : Effect.succeed(true),
            hostWork,
          )
        : {
            routes: Layer.mergeAll(
              noRevitBoundary(),
              bridgeWsRoute,
              Layer.unwrap(
                makeCallRoute({
                  origin: baseUrl,
                  workspace: hostWork.workspace,
                  pointers: hostWork.pointers,
                }),
              ),
              opsCatalogRoute(spa),
              noRevitHostStatusRoute,
            ),
          };

      let liveInProc: InProcDoor | undefined;
      const inProcProxy: InProcDoor = {
        handle: (request, id) => {
          if (!liveInProc)
            return Promise.reject(new TypeError("The in-process Pe door is not ready."));
          return liveInProc.handle(request, id);
        },
        fetch: (id) => (input, init) => {
          if (!liveInProc)
            return Promise.reject(new TypeError("The in-process Pe door is not ready."));
          return liveInProc.fetch(id)(input, init);
        },
        client: (id) => {
          if (!liveInProc) throw new TypeError("The in-process Pe door is not ready.");
          return liveInProc.client(id);
        },
      };

      readRuntime.inProc = inProcProxy;

      const innerRoutes = Layer.mergeAll(
        composition.routes,
        capturesRoute,
        ...(revit ? [revitWindowCaptureRoute] : []),
        historyRoutes(history),
        feedRoute,
        adminShutdownRoute,
        adminWindowRoute,
        ...(revit ? [nativeReceiptsRoute] : []),
        updateRoutes,
        peRoutesLayer(options.routeRegistrations, hostWork, undefined, baseUrl, readRuntime),
        demoRoutes(),
        pagesRoute(undefined, undefined, frontendOrigin, views, inProcProxy),
        webUrl
          ? HttpRouter.add(...requireHostMount("GET", "/*", "Reading").address, (req) =>
              isNavigation(req) ? spa(req) : emptyNotFound,
            )
          : staticSpaLayer(options.webRoot),
        doorPermissionMiddleware,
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

  const core =
    options.coreLayer ??
    desktopHostLayer(options.config, {
      ...options.coreOptions,
      readRuntime,
      ports: {
        ...options.coreOptions?.ports,
        principalVerifier: {
          port,
          authenticateRequest: options.authenticateRequest,
          resolveMcpSession: options.resolveMcpSession,
          onRunLifecycle: options.onRunLifecycle,
          ...options.coreOptions?.ports?.principalVerifier,
        },
      },
    });

  const picturesLayer = PictureCaptureStore.layer();
  const homeFilesLayer = HomeFiles.layer(options.config.stateTree().home, {
    firm: firmRootPath,
    homes: contentHomes,
    observeHomes: observeContentRoots,
  });
  const baseServices = Layer.mergeAll(
    core,
    NodeHttpClient.layerUndici,
    Layer.succeed(HostLifecycle, options.lifecycle),
    UpdateLive,
    picturesLayer,
    homeFilesLayer,
    ReceiptsLive.pipe(Layer.provide(core)),
    NodeServices.layer,
  );
  const projectedServices = Layer.unwrap(
    Effect.gen(function* () {
      const pictures = yield* PictureCaptureStore;
      const homeFiles = yield* HomeFiles;
      readRuntime.homeFiles = homeFiles;
      readRuntime.pictures = pictures;
      return nativeOutputLayer(pictures);
    }),
  ).pipe(Layer.provideMerge(baseServices));
  const marksServices = HostDocumentMarks.layer.pipe(Layer.provideMerge(projectedServices));
  const services = familiesReaderLayer.pipe(Layer.provideMerge(marksServices));
  return { routes, services };
}

const familiesReaderLayer = FamiliesReader.layer(
  Effect.gen(function* () {
    const config = yield* DesktopHostConfig;
    const marks = yield* HostDocumentMarks;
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
      assertFresh: (document, capturedAt) => assertFresh(marks, document, capturedAt),
      documentRow: fleetRosterRow,
      readNative: readFleet,
      workerDocument: (fleet, sdkSession, openId) =>
        fleetResolveSession(fleet, { sdkSession }).pipe(
          Effect.map((attached) => {
            const match = attached.documents.find((doc) => doc.act.fence.openId === openId);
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

/**
 * Assemble the full host app + server as one launchable Layer. `port` is a parameter so the
 * boundary test can boot the real composition on an ephemeral port. HttpServer is provided once
 * (via `NodeHttpServer.layer`) and shared by the router and the service-file writer.
 */
export function makeHttpLive(options: HttpLiveOptions) {
  prepareAgentDirectory();
  const nodeServer = options.nodeServer ?? createServer();
  // Both lanes wait for explicit reads until completion or disconnect; upload limits stay intact.
  nodeServer.setTimeout(0);
  const ServerLive = hostServerLayer(nodeServer, options.port);

  const port = () => {
    const address = nodeServer.address();
    return address && typeof address !== "string" ? address.port : options.port;
  };
  const { routes, services } = makePeAppLayer(options, port);
  // The request handler is installed before publishing the claim. Readers and marks close
  // before the fleet; the composing runtime owns receipts beyond all of these resources.
  return ServiceFileLive.pipe(
    Layer.provideMerge(
      HttpRouter.serve(routes.pipe(socketsClosedAfter(nodeServer)), {
        routerConfig: { maxParamLength: maxHeaderSize },
        disableLogger: true,
        middleware: logHttpResponse,
      }).pipe(Layer.provideMerge(ServerLive)),
    ),
    Layer.provide(services),
  );
}
