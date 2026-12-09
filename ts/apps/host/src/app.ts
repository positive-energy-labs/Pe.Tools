import {
  builtinFileLayer,
  defaultReadOwner,
  historicalRoutes,
  ReadOwner,
  type ReadOwnerOptions,
} from "./builtin-inputs.ts";
import { requireHostMount } from "./command-registry.ts";
import { HostInputContext } from "./input-context.ts";
import { nativeReadRoot } from "./native-read-root.ts";
import { historyRoutes } from "./reads/history-routes.ts";
export { readInputRoutes } from "./builtin-inputs.ts";
export { nativeReadRoot } from "./native-read-root.ts";

import { NodeHttpClient, NodeHttpServer, NodeServices } from "@effect/platform-node";
import { catalogWorkSpecs } from "@pe/host-contracts/agent";
import { hostProcessIdentity } from "@pe/host-contracts/contracts";
import { settingsSchemaPath } from "@pe/host-contracts/settings-schema";
import { RevitBridge } from "@pe/host-internal/bridge";
import { HostNativeRead } from "@pe/host-internal/native-read";
import { RequestIdentity } from "@pe/host-internal/request-identity";
import { createRouteRegistrations } from "@pe/mcps";
import { type PeaRuntimeCapabilities } from "@pe/runtime";
import { observedNodeWebSocket } from "@pe/runtime/node-websocket";
import { Context, Deferred, Effect, Layer, Option, PubSub } from "effect";
import { HttpRouter, HttpServerResponse as Response } from "effect/http";
import { readFileSync } from "node:fs";
import { createServer, maxHeaderSize, type IncomingMessage, type Server } from "node:http";
import { join } from "node:path";
import { hostLoadedFamilies } from "../../../packages/mcps/src/pea/families-admission.ts";
import { prepareAgentDirectory } from "./agent-directory.ts";
import { RevitBridgeLive } from "./bridge.ts";
import { makeCallRoute } from "./call-route.ts";
import { capturesRoute, PictureCaptureStore } from "./captures-route.ts";
import { ListenedAt } from "./claim-telemetry.ts";
import { contentHomesFound } from "./content-roots.ts";
import { demoRoutes } from "./demo-owner.ts";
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
import { hostCaptureStoreLayer, hostOwnership } from "./host-ownership.ts";
import { peRoutesLayer } from "./host-program.ts";
import { getHostStatus } from "./local-ops.ts";
import { currentMachine } from "./machine.ts";
import { mcpRoute } from "./mcp-route.ts";
import { nativeReceiptsRoute } from "./native-receipts-route.ts";
import { isNavigation, opsCatalogRoute, type SpaFallback } from "./ops-catalog.ts";
import { nativeViews } from "./page-native-view.ts";
import { pagesRoute } from "./pages-route.ts";
import { peApiErrorsLayer } from "./pe-routes.ts";
import { ReceiptExport, type ReceiptExporter } from "./receipt-export.ts";
import {
  requestIdentityLayer,
  type IdentityOptions,
  type T3PluginAuthResult,
} from "./request-identity.ts";
import { logHttpResponse } from "./request-log.ts";
import { revitWindowCaptureRoute } from "./revit-window-capture.ts";
import { RunRegistry } from "./run-registry.ts";
import { SdkDriverLive } from "./sdk-session.ts";
import { closeServerSockets, socketsClosedAfter } from "./server-teardown.ts";
import { instancesReadingsRoute } from "./session-route.ts";
import { staticSpaLayer } from "./static-spa.ts";
import { threadPointerPort } from "./thread-pointers.ts";
import { UpdateReader, type UpdateFact } from "./update-reader.ts";
import { makeInstalledUpdateReader, updateRoutes } from "./update-route.ts";

export { resolveWebRoot } from "./static-spa.ts";

// Live settings authoring schema, straight from the connected session, at the
// library path settings documents store as $schema.
// Never persisted: value-domain samples inside are derived from the open document.
const settingsSchemaRoute = HttpRouter.add(
  ...requireHostMount("GET", "/schemas/settings/*", "Reading").address,
  (req) =>
    Effect.gen(function* () {
      const identity = yield* RequestIdentity;
      const schemaUrl = settingsSchemaPath(req.url);
      if (!schemaUrl)
        return Response.jsonUnsafe({ error: `No schema at ${req.url}` }, { status: 404 });
      const result = yield* Effect.result(
        (yield* HostNativeRead).read({
          key: "settings.schema",
          input: { schemaUrl },
          scope: identity.scope,
        }),
      );
      if (result._tag === "Failure")
        return Response.jsonUnsafe(
          { error: String(result.failure.message ?? result.failure) },
          { status: result.failure.status },
        );
      const value = result.success.value;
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
      const bridge = yield* RevitBridge;
      const sessions = yield* bridge.list;
      return yield* Response.json(
        yield* getHostStatus(
          {
            connected: sessions.length > 0,
            runtimeMatch: sessions.every((session) => session.runtimeMatch === "verified")
              ? "verified"
              : "unknown",
          },
          undefined,
          null,
          contentHomesFound(),
        ),
      );
    }),
);

/** Live Revit bridge event stream over WebSocket (`/pe/bridge`). */
const bridgeWsRoute = HttpRouter.add(
  ...requireHostMount("GET", "/pe/bridge", "Reading").address,
  (req) =>
    Effect.gen(function* () {
      const bridge = yield* RevitBridge;
      const socket = yield* req.upgrade;
      const { pull } = yield* socket.reader;
      const writer = yield* socket.writer;
      const sessions = yield* bridge.list;
      yield* writer.write(JSON.stringify({ type: "bridge.snapshot", sessions }));
      const sub = yield* PubSub.subscribe(bridge.events);
      yield* Effect.forkScoped(
        Effect.forever(
          Effect.flatMap(PubSub.take(sub), (event) =>
            writer.write(JSON.stringify({ type: "bridge.event", event })),
          ),
        ).pipe(Effect.ignore),
      );
      yield* Effect.forever(
        pull.pipe(
          Effect.flatMap((chunks) =>
            Effect.forEach(chunks, (chunk) => {
              const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
              try {
                const msg = JSON.parse(text) as { type?: unknown };
                if (msg?.type === "ping") return writer.write(JSON.stringify({ type: "pong" }));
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
    Effect.sync(() => {
      const installed = hostOwnership.lane === "installed";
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
    provider: RevitBridgeLive,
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
          const { work, retainedCall, nativeBody } = yield* ReadOwner;
          return yield* makeCallRoute(
            undefined,
            { workspace: work.workspace, workReads: work.reads },
            { origin, families, pointers: work.pointers, retainedRead: retainedCall, nativeBody },
          );
        }),
      ),
    ),
  };
}

/** Root-fixed selection: the live factory is not even called on a historical/fixture lane. */
const hostInputGraph = <A, E, R, B, F, S>(
  inputs: HostInputContext["Service"],
  live: () => Layer.Layer<A, E, R>,
  recording: () => Layer.Layer<B, F, S>,
): Layer.Layer<A & B, E | F, R | S> => (inputs.lane.kind === "live" ? live() : recording());

export const RevitBridgeSocket = observedNodeWebSocket("Revit bridge", "127.0.0.1");

/**
 * Both source graphs stop listening and retire browser sockets before the platform's own
 * shutdown waits on them. The platform detaches its request handler when the serve scope closes,
 * seconds before it calls `server.close()`; a request landing in between is never answered, and a
 * `close()` that only waits would wait on that socket for good. This finalizer depends on the
 * server, so it runs after the routes are released and before that wait. It is the idempotent
 * fallback: {@link socketsClosedAfter} closes the sockets earlier, but only once the routes
 * have built, so a route graph that fails to build still reaches this one.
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

function historicalHttpLive(options: HttpLiveOptions) {
  const server = options.nodeServer ?? createServer();
  const port = () => {
    const address = server.address();
    return address && typeof address !== "string" ? address.port : options.port;
  };
  const identity = requestIdentityLayer({
    port,
    frontendOrigin: Effect.succeed(undefined),
  });
  return ServiceFileLive.pipe(
    Layer.provideMerge(
      HttpRouter.serve(
        historicalRoutes(options.inputs, options.webRoot).pipe(
          Layer.provide(identity),
          socketsClosedAfter(server),
        ),
      ).pipe(Layer.provideMerge(hostServerLayer(server, options.port))),
    ),
    Layer.provide(Layer.succeed(HostLifecycle, options.lifecycle)),
    Layer.provide(NodeServices.layer),
  );
}

export interface HttpLiveOptions {
  /** Preferred listen port (0 = ephemeral, used by the boundary test). */
  readonly inputs: HostInputContext["Service"];
  readonly port: number;
  readonly capabilities: PeaRuntimeCapabilities;
  /** Injected listener for socket lifecycle tests. */
  readonly nodeServer?: Server;
  /** Delegated auth callback from `T3PluginHost.authenticateRequest` when mounted as a plugin. */
  readonly authenticateRequest?: (req: IncomingMessage) => Promise<T3PluginAuthResult>;
  /** A T3 thread bearer at `/pe/mcp` as Pea's caller of its live turn, when mounted as a plugin. */
  readonly resolvePeaBearer?: IdentityOptions["resolvePeaBearer"];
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
  /** Explicit primitive input ports; the HTTP, Work and retained owners remain the production graph. */
  readonly reads?: Omit<ReadOwnerOptions, "live"> & {
    readonly live?: Omit<NonNullable<ReadOwnerOptions["live"]>, "owner">;
  };
}

/**
 * Shared Pe Host router + services graph used by BOTH standalone `makeHttpLive` and the single-server
 * T3 plugin (`plugin.ts`). Returns a route layer with all Pe services provided, ready to feed into
 * `HttpRouter.serve` OR `HttpRouter.toHttpEffect` + `NodeHttpServer.makeHandler`.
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
  const identity = Layer.unwrap(
    Effect.map(ReceiptExport, (telemetry) =>
      requestIdentityLayer({
        authenticateRequest: options.authenticateRequest,
        resolvePeaBearer: options.resolvePeaBearer,
        port,
        telemetry,
        webBuild: hostOwnership.lane === "installed" ? telemetry.stamps.web?.build : undefined,
        frontendOrigin,
      }),
    ),
  ).pipe(Layer.provide(peApiErrorsLayer));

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
        provider: RevitBridgeLive,
        routes: Layer.mergeAll(
          noRevitBoundary(),
          bridgeWsRoute,
          Layer.unwrap(
            Effect.gen(function* () {
              const { work, retainedCall, nativeBody } = yield* ReadOwner;
              return yield* makeCallRoute(
                undefined,
                { workspace: work.workspace, workReads: work.reads },
                {
                  origin: baseUrl,
                  pointers: work.pointers,
                  retainedRead: retainedCall,
                  nativeBody,
                },
              );
            }),
          ),
          opsCatalogRoute(spa),
          noRevitHostStatusRoute,
        ),
      };
  const AppRoutes = Layer.unwrap(
    Effect.gen(function* () {
      const reads = yield* defaultReadOwner(options.inputs, {
        registrations,
        pointers: threadPointerPort(options.inputs),
        ...options.reads,
      });
      const work = reads.work;
      const CommonAppLive = Layer.mergeAll(
        mcpRoute(baseUrl),
        capturesRoute,
        ...(revit && options.inputs.lane.kind === "live" ? [revitWindowCaptureRoute] : []),
        pagesRoute(undefined, undefined, frontendOrigin, views, baseUrl),
        historyRoutes(reads.history),
        feedRoute,
        adminShutdownRoute,
        adminWindowRoute,
        ...(revit ? [nativeReceiptsRoute] : []),
        updateRoutes,
        peRoutesLayer(options.routeRegistrations, work, reads.invocation, baseUrl),
        demoRoutes(),
        webUrl
          ? HttpRouter.add(...requireHostMount("GET", "/*", "Reading").address, (req) =>
              isNavigation(req) ? spa(req) : emptyNotFound,
            )
          : staticSpaLayer(options.webRoot),
      );

      const context = Context.add(
        Context.add(reads.services, ReadOwner, reads),
        HostInputContext,
        options.inputs,
      );
      return Layer.mergeAll(composition.routes, CommonAppLive).pipe(
        HttpRouter.provideRequest(Layer.succeedContext(context)),
        Layer.provide(Layer.succeedContext(context)),
      );
    }),
  );

  const routes = AppRoutes.pipe(
    Layer.provide(identity),
    nativeReadRoot(SdkDriverLive, options.inputs),
  );
  const baseServices = Layer.mergeAll(
    NodeHttpClient.layerUndici,
    Layer.succeed(HostLifecycle, options.lifecycle),
    UpdateLive,
    RunRegistry.layer,
    hostCaptureStoreLayer(),
    builtinFileLayer(),
    PictureCaptureStore.layer(),
    ReceiptsLive,
    NodeServices.layer,
  );
  const bridgeServices = composition.provider.pipe(Layer.provideMerge(baseServices));
  const marksServices = HostDocumentMarks.layer.pipe(Layer.provideMerge(bridgeServices));
  const services = FamiliesReader.layer.pipe(Layer.provideMerge(marksServices));
  return { routes, services };
}

/**
 * Assemble the full host app + server as one launchable Layer. `port` is a parameter so the
 * boundary test can boot the real composition on an ephemeral port. HttpServer is provided once
 * (via `NodeHttpServer.layer`) and shared by the router and the service-file writer.
 */
export function makeHttpLive(options: HttpLiveOptions) {
  prepareAgentDirectory();
  return hostInputGraph(
    options.inputs,
    () => liveHttpLive(options),
    () => historicalHttpLive(options),
  );
}

function liveHttpLive(options: HttpLiveOptions) {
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
  // before the bridge; the composing runtime owns receipts beyond all of these resources.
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
