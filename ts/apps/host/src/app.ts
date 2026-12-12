import {
  NodeHttpClient,
  NodeHttpServer,
  NodeHttpServerRequest,
  NodeServices,
} from "@effect/platform-node";
import { catalogWorkSpecs } from "@pe/host-contracts/agent";
import { hostProcessIdentity } from "@pe/host-contracts/contracts";
import { settingsSchemaPath } from "@pe/host-contracts/settings-schema";
import {
  CheckpointHistory,
  identify,
  makeInProcDoor,
  PrincipalVerifier,
  RequestIdentity,
  RevitFleet,
  RevitRead,
  RunRegistry,
  type InProcDoor,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { hostLoadedFamilies } from "@pe/product-catalog/node/families-admission";
import { createRouteRegistrations } from "@pe/product-catalog/node/routes";
import { type PeaRuntimeCapabilities } from "@pe/runtime";
import { observedNodeWebSocket } from "@pe/runtime/node-websocket";
import { Deferred, Effect, Layer, Option, Stream } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse as Response } from "effect/http";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, maxHeaderSize, type IncomingMessage, type Server } from "node:http";
import { join } from "node:path";
import { prepareAgentDirectory } from "./agent-directory.ts";
import { makeCallRoute } from "./call-route.ts";
import { capturesRoute, PictureCaptureStore } from "./captures-route.ts";
import { ListenedAt } from "./claim-telemetry.ts";
import { requireHostMount } from "./command-registry.ts";
import { desktopHostLayer, type DesktopHostOptions, type DesktopHostServices } from "./compose.ts";
import { contentHomesFound } from "./content-roots.ts";
import { demoRoutes } from "./demo-owner.ts";
import { DesktopHostConfig, type DesktopHostConfigValue } from "./desktop-config.ts";
import { HostDocumentMarks } from "./document-marks.ts";
import { FamiliesReader } from "./families-reader.ts";
import { feedRoute } from "./feed.ts";
import {
  adminShutdownRoute,
  adminWindowRoute,
  HostLifecycle,
  resolveHostVersion,
  ServiceFileLive,
} from "./host-lifecycle.ts";
import { peRoutesLayer } from "./host-program.ts";
import { HostInputContext } from "./input-context.ts";
import { getHostStatus } from "./local-ops.ts";
import {
  isDirectLoopback,
  type T3McpSession,
  type T3PluginAuthResult,
  type T3RunLifecycleEvent,
} from "./local/plugin-types.ts";
import { currentMachine } from "./machine.ts";
import { mcpRoute } from "./mcp-route.ts";
import { nativeReceiptsRoute } from "./native-receipts-route.ts";
import { isNavigation, opsCatalogRoute, type SpaFallback } from "./ops-catalog.ts";
import { nativeViews } from "./page-native-view.ts";
import { pagesRoute } from "./pages-route.ts";
import { historyRoutes } from "./reads/history-routes.ts";
import { ReceiptExport, type ReceiptExporter } from "./receipt-export.ts";
import { logHttpResponse } from "./request-log.ts";
import { revitWindowCaptureRoute } from "./revit-window-capture.ts";
import { closeServerSockets, socketsClosedAfter } from "./server-teardown.ts";
import { instancesReadingsRoute } from "./session-route.ts";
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

/**
 * Core HTTP identity middleware over `@pe/host-core`'s `PrincipalVerifier` + `identify` + `RunRegistry`.
 * Provides `@pe/host-core`'s `RequestIdentity` on every HTTP fiber with zero AsyncLocalStorage.
 */
const coreRequestIdentityMiddleware = (port: () => number) =>
  HttpRouter.middleware<{
    provides: RequestIdentity;
    requires: PrincipalVerifier | RunRegistry;
  }>()(
    (handler) =>
      Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        const verifier = yield* PrincipalVerifier;
        const raw = rawNodeRequest(req);
        const peerAddress = Option.getOrUndefined(req.remoteAddress) ?? raw?.socket?.remoteAddress;
        const via = isDirectLoopback(req.headers, peerAddress, port()) ? "local" : "tailnet";
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (v !== undefined) headers.set(k, v);
        }
        const webReq = new Request(
          new URL(req.originalUrl, `http://127.0.0.1:${port() || 80}`).toString(),
          { method: req.method, headers },
        );
        const verified = yield* verifier.verify(webReq, via);
        const identified = yield* Effect.result(identify(verified, randomUUID(), via));
        if (identified._tag === "Failure") {
          return Response.jsonUnsafe(
            {
              refusal: {
                code: identified.failure.problem,
                detail: identified.failure.message,
              },
            },
            { status: identified.failure.status },
          );
        }
        return yield* Effect.provideService(handler, RequestIdentity, identified.success);
      }),
    { global: true },
  );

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
          return yield* makeCallRoute(undefined, undefined, { origin, families });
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
  /** Preferred listen port (0 = ephemeral, used by the boundary test). */
  readonly inputs: HostInputContext["Service"];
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
  const registrations = [
    ...(options.routeRegistrations ?? createRouteRegistrations)({
      loadedFamilies: (...args) => hostLoadedFamilies(`http://127.0.0.1:${port()}`)(...args),
    }),
    // Route-free catalog owners: Work with no Page (ADR 0030 rule 2). Pea's doors list them like any Work.
    ...Object.values(catalogWorkSpecs).map((spec) => ({ spec })),
  ];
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
  const composition = revit
    ? (options.revitCompositionFactory ?? makeRevitComposition)(
        spa,
        baseUrl,
        webUrl ? Deferred.isDone(webUrl) : Effect.succeed(true),
      )
    : {
        routes: Layer.mergeAll(
          noRevitBoundary(),
          bridgeWsRoute,
          Layer.unwrap(makeCallRoute(undefined, undefined, { origin: baseUrl })),
          opsCatalogRoute(spa),
          noRevitHostStatusRoute,
        ),
      };

  const identity = coreRequestIdentityMiddleware(port);

  // Pe routes inner graph (everything except `/pe/mcp`) so `makeInProcDoor` serves in-process
  // calls from `/pe/mcp` tools and `pagesRoute` `live.forward` with zero loopback HTTP (P-009).
  const AppRoutes = Layer.unwrap(
    Effect.gen(function* () {
      const history = yield* CheckpointHistory;
      const peInnerRoutes = Layer.mergeAll(
        composition.routes,
        capturesRoute,
        ...(revit && options.inputs.lane.kind === "live" ? [revitWindowCaptureRoute] : []),
        historyRoutes(history),
        feedRoute,
        adminShutdownRoute,
        adminWindowRoute,
        ...(revit ? [nativeReceiptsRoute] : []),
        updateRoutes,
        peRoutesLayer(options.routeRegistrations, undefined, undefined, baseUrl),
        demoRoutes(),
        webUrl
          ? HttpRouter.add(...requireHostMount("GET", "/*", "Reading").address, (req) =>
              isNavigation(req) ? spa(req) : emptyNotFound,
            )
          : staticSpaLayer(options.webRoot),
      );
      const inProc: InProcDoor = yield* makeInProcDoor(peInnerRoutes);
      const outerRoutes = Layer.mergeAll(
        peInnerRoutes,
        mcpRoute(inProc),
        pagesRoute(undefined, undefined, frontendOrigin, views, inProc),
      );
      return outerRoutes.pipe(
        HttpRouter.provideRequest(Layer.succeed(HostInputContext, options.inputs)),
        Layer.provide(Layer.succeed(HostInputContext, options.inputs)),
      );
    }),
  );

  const routes = AppRoutes.pipe(Layer.provide(identity));

  const core =
    options.coreLayer ??
    desktopHostLayer(options.config, {
      ...options.coreOptions,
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

  const baseServices = Layer.mergeAll(
    core,
    NodeHttpClient.layerUndici,
    Layer.succeed(HostLifecycle, options.lifecycle),
    UpdateLive,
    PictureCaptureStore.layer(),
    ReceiptsLive,
    NodeServices.layer,
  );
  const marksServices = HostDocumentMarks.layer.pipe(Layer.provideMerge(baseServices));
  const services = FamiliesReader.layer.pipe(Layer.provideMerge(marksServices));
  void registrations;
  return { routes, services };
}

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
