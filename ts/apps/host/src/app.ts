import { parameterReader } from "./cell-edit.ts";
import { podProducts } from "./pod-index.ts";
import { NodeHttpClient, NodeHttpServerRequest, NodeServices } from "@effect/platform-node";
import { FamiliesReader, type FamiliesReaderPorts } from "@pe/families-host";
import { catalogWorkSpecs } from "./catalog-work-actions.ts";

import {
  HOST_CONTEXT_HEADER,
  HOST_RUNTIME_SERVICE_HEADER,
  HOST_RUNTIME_SERVICE_QUERY,
  hostProcessIdentity,
  PE_MCP_PATH,
  PE_SIGN_IN_PATH,
} from "@pe/host-contracts/contracts";
import { LastPerson, pageKeyOf, pageSlugOf, routeKeys } from "@pe/host-contracts/agent";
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
import { DesignAlternatives } from "@pe/host-core/history";
import { cacheKv } from "@pe/host-core/cache";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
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
import { contentHomesFound } from "./content-roots.ts";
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
  claimedServiceAuthority,
  HostLifecycle,
  resolveHostVersion,
} from "./host-lifecycle.ts";
import { identityRefusal, refusalJson, refusalOf } from "./http-problems.ts";
import { getHostStatus } from "./local-ops.ts";
import { resolveSessionLaunchSpec } from "./local/installed-app.ts";
import { findPeProduct, RevitOperatorClient } from "./local/index.ts";
import { PE_TOOLS_PRODUCT_ID } from "./local/revit-transport.ts";
import { isDirectLoopback } from "./local/plugin-types.ts";
import { MachineOwner } from "./machine.ts";
import { mcpRoute, PE_MCP_PROTECTED_RESOURCE_PATH, requestPublicOrigin } from "./mcp-route.ts";
import { nativeReceiptsRoute } from "./native-receipts-route.ts";
import type { ActivityHistory } from "./activity.ts";
import { bluebeamSessionsRoot } from "./bluebeam-sessions.ts";
import { activityReader, type PeaTurns } from "./reads/shell-activity.ts";
import type { PodAutomationsService } from "./pod-jobs.ts";
import { RevitObservations, observeDocuments } from "./revit-observations.ts";
import { isNavigation, opsCatalogRoute, type SpaFallback } from "./ops-catalog.ts";
import { contextCallerOf } from "./page-identity.ts";
import { PAGE_LIBRARY_SOURCES } from "./page-library-sources.ts";
import { bindPageLive, pagesRoute } from "./pages-route.ts";
import { peApiErrorsLayer, type HostWork } from "./pe-routes.ts";
import { LastPersonLive } from "./last-person.ts";
import { desktopMachineLayer, peRoutesLayer } from "./pe-services.ts";
import type { DesktopReadRuntime } from "./reads/desktop-reads.ts";
import { historyRoutes } from "./reads/history-routes.ts";
import { ReceiptExport, type ReceiptExporter } from "./receipt-export.ts";
import { revitWindowCaptureRoute } from "./revit-window-capture.ts";
import { instancesReadingsRoute, makeSdkReadings } from "./session-route.ts";
import { settingsSchemaPath } from "./settings-schema.ts";
import { staticSpaLayer } from "./static-spa.ts";
import { servedWebStamp } from "./build-stamp.ts";
import { threadPointerPort } from "./thread-pointers.ts";
import {
  makeInstalledUpdateReader,
  UpdateReader,
  updateRoutes,
  type UpdateFact,
} from "./update-route.ts";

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
const PAGE_LIBRARY_PATHS = new Set(
  Object.keys(PAGE_LIBRARY_SOURCES).map((file) => `/pages/${file}`),
);
const PAGE_ASSET =
  /^\/pages\/[^/]+\/(?:[^/]+\/)*[^/]+\.(?:m?js|css|json|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|otf|wasm|txt|csv)$/i;
const isStaticPublicRead = (documentRead: boolean, pathname: string) =>
  documentRead &&
  (STATIC_PUBLIC_PATH.test(pathname) ||
    PAGE_LIBRARY_PATHS.has(pathname) ||
    PAGE_ASSET.test(pathname));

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
            "/pe/pages/capture",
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
      if (
        post &&
        (path === "/host/update" || path === "/host/update/automatic") &&
        caller.kind !== "human"
      )
        return identityRefusal("human.only", "Updating this host requires its owner.", 403);
      if (reading || (post && (path === "/call" || path === "/pe/do"))) return yield* handler;
      const admission = yield* Effect.result(writer(identity));
      if (admission._tag === "Failure")
        return Response.jsonUnsafe(...refusalJson("permission", admission.failure));
      return yield* handler;
    }).pipe(
      Effect.tap((response) =>
        Effect.gen(function* () {
          const code = refusalOf(response);
          if (code) (yield* ReceiptExport).countRefusal(code, (yield* RequestIdentity).caller);
        }),
      ),
    ),
  { global: true },
);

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
    requires: PrincipalVerifier | RunRegistry | HostLifecycle | LastPerson | ReceiptExport;
  }>()(
    (handler) =>
      Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        const verifier = yield* PrincipalVerifier;
        const lastPerson = yield* LastPerson;
        const lifecycle = yield* HostLifecycle;
        const receipts = yield* ReceiptExport;
        const refuse = (...[code, message, status]: Parameters<typeof identityRefusal>) =>
          Effect.sync(() => {
            receipts.countRefusal(code, { kind: "anonymous" });
            return identityRefusal(code, message, status);
          });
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
            return yield* refuse(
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
        if (flatHeaders["x-pe-service-token"] !== undefined && !serviceAdmin) {
          if (!health)
            return yield* refuse(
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

        const isMcpPath = pathname === PE_MCP_PATH || pathname.startsWith(`${PE_MCP_PATH}/`);
        const isMcpResourceMetadata = documentRead && pathname === PE_MCP_PROTECTED_RESOURCE_PATH;
        const mcpChallenge = () => {
          const publicOrigin = requestPublicOrigin(flatHeaders, boundPort, directLoopback);
          return `Bearer resource_metadata="${publicOrigin}${PE_MCP_PROTECTED_RESOURCE_PATH}"`;
        };
        const hasBearer = /^Bearer\s+\S+/i.test(flatHeaders.authorization ?? "");
        if (hasBearer) {
          if (browser) {
            return yield* refuse(
              "context.unknown",
              "A browser request cannot present a T3 thread bearer.",
              403,
            );
          }
          if (!directLoopback && !isMcpPath) {
            return yield* refuse(
              "identity.local-only",
              "A T3 thread bearer is honored only on the loopback.",
              403,
            );
          }
        }

        const webReq = new Request(url, { method: req.method, headers: flatHeaders });
        const verified = yield* verifier.verify(webReq, via);

        if (verified.kind === "rejected") {
          if (hasBearer) {
            if (verified.reason === "local-only") {
              return yield* refuse(
                "identity.local-only",
                "A T3 thread bearer is honored only on the loopback.",
                403,
              );
            }
            const rejected = yield* refuse(
              "context.unknown",
              "T3 does not know this bearer, or its session ended.",
              401,
            );
            return isMcpPath
              ? Response.setHeader(rejected, "www-authenticate", mcpChallenge())
              : rejected;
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
          return yield* refuse("identity.host", "Credential rejected.", 403);
        }
        if (
          (verified.kind === "person" && verified.role === "guest") ||
          (verified.kind === "agent" && verified.initiator === "guest")
        ) {
          return yield* refuse("identity.host", "Guest Share has no Pe access.", 403);
        }

        if (health && peaActive?.())
          yield* HttpEffect.appendPreResponseHandler((_request, response) =>
            Effect.succeed(
              response.status === 200
                ? Response.setHeader(response, "x-pe-active-run", "1")
                : response,
            ),
          );

        if (!directLoopback && verified.kind === "absent" && !isMcpResourceMetadata) {
          const required = yield* refuse("identity.required", "Authentication required.", 401);
          return isMcpPath
            ? Response.setHeader(required, "www-authenticate", mcpChallenge())
            : required;
        }

        if (
          !directLoopback &&
          (pathname.startsWith("/admin/") ||
            pathname === "/pe/share" ||
            pathname.startsWith("/pe/share/"))
        ) {
          return yield* refuse(
            "identity.local-only",
            "This control is available only on the local loopback authority.",
            403,
          );
        }

        if (
          verified.kind === "person" &&
          verified.role === "client" &&
          (pathname === "/pe/mcp" || pathname.startsWith("/pe/mcp/"))
        ) {
          return yield* refuse(
            "identity.host",
            "A client session reads Pe; it cannot open an MCP session.",
            403,
          );
        }

        if (serviceAdmin) {
          const presentedServiceToken = flatHeaders["x-pe-service-token"];
          const authorizes = yield* claimedServiceAuthority(lifecycle);
          const preClaimShutdown =
            pathname === "/admin/shutdown" &&
            presentedServiceToken === undefined &&
            authorizes === undefined &&
            (verified.kind === "absent" ||
              (verified.kind === "person" && verified.role === "owner"));
          if (authorizes?.(flatHeaders) || preClaimShutdown) {
            const serviceId: RequestIdentityValue = {
              requestId: randomUUID(),
              caller: { kind: "service", service: config.serviceName },
              readOnly: false,
            };
            return yield* Effect.provideService(next, RequestIdentity, serviceId);
          }
          if (presentedServiceToken !== undefined)
            return yield* refuse("identity.host", "Service credential rejected.", 403);
        }

        const serve = Effect.fnUntraced(function* (admitted: RequestIdentityValue) {
          const person =
            admitted.caller.kind === "human"
              ? Option.getOrUndefined(yield* lastPerson.read)
              : undefined;
          const ownsUnnamed = person === Option.getOrUndefined(yield* lastPerson.first);
          const identity: RequestIdentityValue =
            admitted.caller.kind === "human" && person
              ? {
                  ...admitted,
                  caller: { ...admitted.caller, person, ...(ownsUnnamed && { ownsUnnamed }) },
                }
              : admitted;
          const slug = flatHeaders["x-pe-page"];
          if (slug === undefined)
            return yield* Effect.provideService(next, RequestIdentity, identity);
          const { caller } = identity;
          const page = pageKeyOf(slug);
          if (
            !page ||
            pageSlugOf(page) !== slug ||
            (caller.kind === "page" && caller.page !== page)
          )
            return yield* refuse("identity.page", "Expected one canonical Page slug.", 400);
          if (
            caller.kind === "anonymous" ||
            caller.kind === "service" ||
            (caller.kind === "external-mcp" && !caller.device && !identity.readOnly)
          )
            return yield* refuse(
              "context.missing",
              "Page attribution requires an admitted caller.",
              401,
            );
          return yield* Effect.provideService(next, RequestIdentity, {
            ...identity,
            caller: caller.kind === "page" ? caller : { kind: "page", page, initiator: caller },
          });
        });
        const presentedContext = flatHeaders[HOST_CONTEXT_HEADER];
        if (presentedContext !== undefined) {
          if (
            browser ||
            !directLoopback ||
            verified.kind === "agent" ||
            (verified.kind === "person" && (verified.role !== "owner" || verified.device))
          ) {
            return yield* refuse(
              "context.unknown",
              "A browser or remote request cannot present a caller context.",
              403,
            );
          }
          const ctxCaller = contextCallerOf(presentedContext);
          if (!ctxCaller) {
            return yield* refuse(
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
          return yield* serve(ctxId);
        }

        if (directLoopback && browser) {
          const allowedFrontend = yield* frontendOrigin;
          if (!documentRead && flatHeaders["sec-fetch-site"] === "cross-site")
            return yield* refuse(
              "identity.origin",
              "Cross-site requests cannot change this host.",
              403,
            );
          const expectedHostOrigin = `http://127.0.0.1:${boundPort}`;
          if (origin !== undefined && origin !== expectedHostOrigin && origin !== allowedFrontend) {
            return yield* refuse(
              "identity.origin",
              "Origin is not this host or its recorded checkout frontend.",
              403,
            );
          }
          const pageBuild = flatHeaders["x-pe-web-build"];
          if (webBuild && pageBuild !== undefined) {
            yield* HttpEffect.appendPreResponseHandler((_request, response) =>
              Effect.succeed(Response.setHeader(response, "x-pe-web-build", webBuild)),
            );
            if (!documentRead && req.method !== "OPTIONS" && pageBuild !== webBuild)
              return yield* refuse("context.missing", "Reload to use the updated Pe.Tools.", 403);
          }
          const staticResource = isStaticPublicRead(documentRead, pathname);
          if (
            !navigation &&
            !staticResource &&
            expectedService === undefined &&
            queryService === null
          ) {
            return yield* refuse(
              "runtime.owner-missing",
              "Browser API requests require their original runtime service identity.",
              403,
            );
          }
        }

        const isClientReadOnly = verified.kind === "person" && verified.role === "client";
        const isPea = verified.kind === "agent";
        const ownNavigation =
          directLoopback &&
          navigation &&
          ["same-origin", "none", undefined].includes(flatHeaders["sec-fetch-site"]);
        const maybeSetBrowserCookie = (res: Response.HttpServerResponse) => {
          if (!isPea && !isClientReadOnly && ownNavigation) {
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

        const pageFrame = pageDocument && destination === "iframe";
        const cookieRequest =
          (pageFrame && flatHeaders["sec-fetch-site"] === "same-origin") ||
          !(
            documentRead &&
            (isNavigation(req) || destination === "document" || destination === "iframe")
          );
        const cookieToken = readCookieValue(flatHeaders.cookie, browserCookieName);
        if (
          directLoopback &&
          browser &&
          cookieRequest &&
          (!isStaticPublicRead(documentRead, pathname) || flatHeaders["x-pe-page"] !== undefined) &&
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
            return yield* refuse(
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
            return yield* serve(browserHuman);
          }
        }

        const identified = yield* Effect.result(identify(verified, randomUUID(), via));
        if (identified._tag === "Failure") {
          return yield* refuse(
            identified.failure.problem,
            identified.failure.message,
            identified.failure.status,
          );
        }
        if (
          pageDocument &&
          identified.success.caller.kind === "anonymous" &&
          !(ownNavigation && destination === "document")
        )
          return yield* refuse("context.missing", "Open this Page in the current app.", 403);
        return maybeSetBrowserCookie(yield* serve(identified.success));
      }),
    { global: true },
  );
};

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
              } catch {}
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
  readonly config: DesktopHostConfigValue;
  readonly coreLayer: Layer.Layer<DesktopHostServices>;
  readonly readRuntime?: DesktopReadRuntime;
  readonly capabilities: PeaRuntimeCapabilities;
  readonly webUrl?: Deferred.Deferred<string>;
  readonly lifecycle: HostLifecycle["Service"];
  readonly updateReader?: UpdateReader["Service"];
  readonly peaActive?: () => boolean;
  readonly peaTurns?: PeaTurns;
  readonly automations?: PodAutomationsService;
  readonly updateFact?: (fact: UpdateFact) => void;
  readonly receipts?: ReceiptExporter;
  readonly activity?: ActivityHistory;
  readonly webRoot: string | null;
  readonly routeRegistrations?: typeof createRouteRegistrations;
}

export function makePeAppLayer(options: PeAppOptions, port: () => number) {
  const ReceiptsLive = options.receipts
    ? Layer.succeed(ReceiptExport, options.receipts)
    : ReceiptExport.layer({ host: null, web: null });
  const UpdateLive = options.updateReader
    ? Layer.succeed(UpdateReader, options.updateReader)
    : Layer.effect(
        UpdateReader,
        Effect.map(RevitOperatorClient, (operator) =>
          makeInstalledUpdateReader(options.updateFact, undefined, operator, options.config),
        ),
      );
  const webUrl = options.webUrl;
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
  const baseUrl = () => `http://127.0.0.1:${port()}`;

  const readRuntime: DesktopReadRuntime = options.readRuntime ?? {};
  const identity = coreRequestIdentityMiddleware(
    port,
    options.config,
    frontendOrigin,
    options.config.lane === "installed" ? servedWebStamp?.build : undefined,
    options.peaActive,
  );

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
      const facts = yield* openHostFacts();
      facts.subscribe((yield* ReceiptExport).onFact);
      if (options.automations) {
        const automations = options.automations;
        facts.subscribe(({ event }) => {
          if (event.kind === "document-sync")
            automations.emitEvent({
              kind: "revit.sync",
              detail: { id: event.id, document: event.document },
            });
        });
      }
      readRuntime.shellActivity = activityReader(
        yield* AuthorityDb,
        facts,
        options.activity,
        bluebeamSessionsRoot(),
        options.peaTurns,
      );
      const observations = new RevitObservations(facts, options.activity);
      if (revit) yield* observeDocuments(observations);
      const history = yield* CheckpointHistory;
      const callbacks = yield* FiberSet.make();
      const runCallback = yield* FiberSet.runtimePromise(callbacks)<RevitFleet | RevitRead>();
      const registrations = [
        ...(options.routeRegistrations ?? createRouteRegistrations)(runCallback),
        ...Object.values(catalogWorkSpecs).map((spec) => ({ spec })),
      ];
      const workspace = new RouteWorkspace({
        registrations,
        derived: () => podProducts().map(({ product, closed }) => ({ spec: product.work, closed })),
        alternatives: yield* DesignAlternatives,
        workRead: yield* WorkRead,
        workWrite: yield* WorkWrite,
        workRoutes: yield* WorkRoutes,
        run: runCallback,
      });
      yield* Effect.promise(() => workspace.ready);
      bindPageLive((say) => {
        const stops = [
          workspace.subscribe(({ scope }) => say("work", scope)),
          facts.subscribe(({ event }) => {
            if (event.kind === "reading") say("reading", event.dep);
          }),
        ];
        return () => stops.forEach((stop) => stop());
      });
      const pointers = threadPointerPort();
      const hostWork: HostWork = {
        workspace,
        registrations,
        pointers,
        parameters: parameterReader(runCallback),
      };

      const { routes: callRoutes, owners: callOwners } = yield* makeCallRoute({
        origin: baseUrl,
        readRuntime,
        workspace,
        pointers,
        families: revit ? yield* FamiliesReader : undefined,
      });
      const sdkReadings = yield* makeSdkReadings((yield* MachineOwner).current);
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
          baseUrl,
          options.automations,
        ),
        demoRoutes(),
        pagesRoute(undefined, undefined, inProcProxy),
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
        mcpRoute(
          inProc,
          new Set([...routeKeys, ...registrations.map(({ spec }) => spec.route)]),
          port,
        ),
        HttpRouter.add("*", "/", httpApp),
        HttpRouter.add("*", "/*", httpApp),
      );
    }),
  );

  const routes = Layer.mergeAll(AppRoutes, peApiErrorsLayer).pipe(Layer.provide(identity));

  const core = options.coreLayer;
  const baseServices = Layer.mergeAll(
    core,
    NodeHttpClient.layerUndici,
    Layer.succeed(HostLifecycle, options.lifecycle),
    UpdateLive.pipe(Layer.provide(core)),
    ReceiptsLive.pipe(Layer.provide(core)),
    NodeServices.layer,
  );
  const services = Layer.mergeAll(
    familiesReaderLayer,
    desktopMachineLayer(options.peaActive),
    LastPersonLive,
  ).pipe(Layer.provideMerge(baseServices));
  return { routes, services, inProc: inProcProxy };
}

const familiesReaderLayer = FamiliesReader.layer(
  Effect.gen(function* () {
    const config = yield* DesktopHostConfig;
    const cacheDb = yield* CacheDb;
    const operator = yield* RevitOperatorClient;
    const scratch = productScratchPath(config.rootPath);
    const timingKey = { ns: "families", key: "read-costs" };
    const readCosts = (db: CoreDb) =>
      db
        .select({ value: cacheKv.value })
        .from(cacheKv)
        .where(and(eq(cacheKv.ns, timingKey.ns), eq(cacheKv.key, timingKey.key)))
        .get()?.value;
    const workerPipes = new Map<string, string>();
    const workerProcesses = new Map<
      string,
      {
        readonly pid: number;
        readonly startTimeUtcTicks: string;
        readonly executablePath?: string | null;
      }
    >();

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
      worker: {
        start: ({ id, year }) =>
          Effect.tryPromise({
            try: async (signal) => {
              const launchSpec = resolveSessionLaunchSpec(config, year);
              const startReq = {
                revitMajorYear: year,
                launchId: id,
                background: true,
                snapshot: config.lane === "dev",
                ...(launchSpec.projectPaths?.length
                  ? { projectPaths: [...launchSpec.projectPaths] }
                  : {}),
                ...(launchSpec.products?.length ? { products: [...launchSpec.products] } : {}),
              };
              await operator.planSession(startReq, signal);
              const started = await operator.startSession(startReq, signal);
              const pipeName =
                findPeProduct(started.session)?.pipeName ??
                started.readyReceipts[0]?.pipeName ??
                started.session.products[0]?.pipeName ??
                null;
              if (pipeName) workerPipes.set(id, pipeName);
              if (started.session.process) {
                workerProcesses.set(id, {
                  pid: started.session.process.pid,
                  startTimeUtcTicks: started.session.process.startTimeUtcTicks,
                  executablePath: started.session.process.executablePath,
                });
              }
              return { ready: Boolean(pipeName) };
            },
            catch: (error) => (error instanceof Error ? error : Error(String(error))),
          }),
        open: ({ id, path }) =>
          Effect.tryPromise({
            try: async (signal) => {
              let pipeName = workerPipes.get(id) ?? null;
              if (!pipeName) {
                const status = await operator.getSessionStatus(id, undefined, signal);
                pipeName = findPeProduct(status)?.pipeName ?? null;
              }
              if (!pipeName) throw new Error(`Worker '${id}' has no ready pipe.`);
              const opened = await operator.forPipe(pipeName, PE_TOOLS_PRODUCT_ID).openDocument(
                {
                  path,
                  detachFromCentral: true,
                  windowMode: "headless",
                  linksPolicy: "allow",
                },
                { requestId: crypto.randomUUID(), signal },
              );
              return { openId: String(opened.fence.openSequence) };
            },
            catch: (error) => (error instanceof Error ? error : Error(String(error))),
          }),
        stop: ({ id }) =>
          Effect.tryPromise({
            try: async (signal) => {
              let result;
              try {
                result = await operator.stopSession(
                  { launchId: id, unsavedPolicy: "discard", force: true },
                  signal,
                );
              } catch (stopError) {
                let proc = workerProcesses.get(id);
                if (!proc) {
                  const status = await operator
                    .getSessionStatus(id, undefined, signal)
                    .catch(() => null);
                  if (status?.process) {
                    proc = {
                      pid: status.process.pid,
                      startTimeUtcTicks: status.process.startTimeUtcTicks,
                      executablePath: status.process.executablePath,
                    };
                  }
                }
                if (proc) {
                  const verified = await operator.verifyProcess(
                    {
                      pid: proc.pid,
                      expectedStartTimeUtcTicks: proc.startTimeUtcTicks,
                      expectedExecutablePath: proc.executablePath ?? null,
                    },
                    signal,
                  );
                  if (!verified.alive || !verified.matched) {
                    workerPipes.delete(id);
                    workerProcesses.delete(id);
                    return;
                  }
                }
                throw stopError;
              }
              if (result.processStop.confirmedDead !== true) {
                throw new Error(`Worker '${id}' teardown did not confirm process exit.`);
              }
              workerPipes.delete(id);
              workerProcesses.delete(id);
            },
            catch: (error) => (error instanceof Error ? error : Error(String(error))),
          }),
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
