import { requireHostMount } from "./command-registry.ts";
import {
  builtinFileLayer,
  defaultReadOwner,
  historicalRoutes,
  ReadOwner,
  type ReadOwnerOptions,
} from "./builtin-inputs.ts";
import { HostInputContext } from "./input-context.ts";
import { historyRoutes } from "./reads/history-routes.ts";
import { nativeReadRoot } from "./native-read-root.ts";
export { readInputRoutes } from "./builtin-inputs.ts";
export { nativeReadRoot } from "./native-read-root.ts";

import { NodeHttpClient, NodeHttpServer, NodeServices } from "@effect/platform-node";
import { catalogWorkSpecs } from "@pe/agent-contracts";
import { hostProcessIdentity } from "@pe/host-contracts/contracts";
import { HostNativeRead } from "@pe/host-internal/native-read";
import { createRouteRegistrations } from "@pe/mcps";
import { type PeaRuntimeCapabilities } from "@pe/runtime";
import { observedNodeWebSocket } from "@pe/runtime/node-websocket";
import { Context, Deferred, Effect, Layer, Option } from "effect";
import { HttpRouter, HttpServerResponse as Response } from "effect/http";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { readFileSync } from "node:fs";
import { Server as NetServer } from "node:net";
import { createServer, maxHeaderSize, ServerResponse, type Server } from "node:http";
import { join } from "node:path";
import { hostLoadedFamilies } from "../../../packages/mcps/src/pea/families-admission.ts";
import { RevitBridge } from "@pe/host-internal/bridge";
import { RevitBridgeLive } from "./bridge.ts";
import { contentHomesFound } from "./content-roots.ts";
import { makeCallRoute } from "./call-route.ts";
import { capturesRoute, PictureCaptureStore } from "./captures-route.ts";
import { revitWindowCaptureRoute } from "./revit-window-capture.ts";
import { Refused } from "@pe/host-internal/refused";

import { demoRoutes } from "./demo-owner.ts";
import { deviceRoutes } from "./device-routes.ts";
import { HostDocumentMarks } from "./document-marks.ts";
import { FamiliesReader } from "./families-reader.ts";
import {
  adminShutdownRoute,
  adminWindowRoute,
  HostLifecycle,
  resolveHostVersion,
  ServiceFileLive,
} from "./host-lifecycle.ts";
import { hostOwnership, hostState } from "./host-ownership.ts";
import { prepareAgentDirectory } from "./agent-directory.ts";
import { getHostStatus } from "./local-ops.ts";
import { currentMachine } from "./machine.ts";
import { mcpRoute } from "./mcp-route.ts";
import { ChatBrowser } from "./chat-browser.ts";
import { nativeViews } from "./page-native-view.ts";
import { chatBrowserRoutes } from "./chat-browser-route.ts";
import { isNavigation, opsCatalogRoute, type SpaFallback } from "./ops-catalog.ts";
import { pagesRoute } from "./pages-route.ts";
import { peApiErrorsLayer } from "./pe-routes.ts";
import { peRoutesLayer } from "./host-program.ts";
import { ReceiptExport, type ReceiptExporter } from "./receipt-export.ts";
import { nativeReceiptsRoute } from "./native-receipts-route.ts";
import { createDevices, devicesKind, type Devices } from "./remote-device.ts";
import { requestIdentityLayer } from "./request-identity.ts";
import { RequestIdentity } from "@pe/host-internal/request-identity";
import { logHttpResponse } from "./request-log.ts";
import { RunRegistry } from "./run-registry.ts";
import { SdkDriverLive } from "./sdk-session.ts";
import { instancesReadingsRoute } from "./session-route.ts";
import { settingsSchemaPath } from "@pe/host-contracts/settings-schema";
import {
  createShare,
  shareIntentFile,
  shareRoute,
  tailscaleCommand,
  type ShareOwner,
} from "./share.ts";
import { staticSpaLayer } from "./static-spa.ts";
import { CaptureStore } from "./observation-store.ts";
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

const RevitBridgeSocket = observedNodeWebSocket("Revit bridge", "127.0.0.1");

const closeServerSockets = (server: Server) =>
  Effect.sync(() => {
    server.close();
    server.closeAllConnections();
  });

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
  Layer.effectDiscard(Effect.addFinalizer(() => closeServerSockets(server))).pipe(
    Layer.provideMerge(
      NodeHttpServer.layer(() => server, {
        host: "127.0.0.1",
        port,
        disablePreemptiveShutdown: true,
        websocket: { WebSocket: RevitBridgeSocket },
      }),
    ),
  );

/**
 * Stops the listener without touching any connection. `http.Server.close()` first calls
 * `closeIdleConnections()`, which treats a connection whose reply was ended but not yet flushed as
 * idle and destroys it, so a backed-up client would lose its reply. The plain `net.Server.close()`
 * only stops accepting; established connections are left to the flush wait and `closeAllConnections`.
 */
const stopAccepting = (server: Server) => NetServer.prototype.close.call(server);

/** Longest teardown waits for replies still flushing to their clients before force-closing. */
const responseFlushTimeoutMs = 2_000;

/**
 * Resolves once every still-unwritten response has flushed or closed, or after the timeout. Returns
 * at once when nothing is pending (the common case), so teardown adds no delay. Its timer is
 * unref'd, and the listeners and timer are cleared however the wait ends, including interruption.
 */
const responsesFlushed = (pending: ReadonlySet<ServerResponse>, timeoutMs: number) =>
  Effect.callback<void>((resume) => {
    const unflushed = [...pending].filter((res) => !res.writableFinished && !res.destroyed);
    if (unflushed.length === 0) return resume(Effect.void);
    const done = new Set<ServerResponse>();
    const listeners = new Map<ServerResponse, () => void>();
    let timer: NodeJS.Timeout | undefined;
    const settle = () => {
      clearTimeout(timer);
      for (const [res, onEnd] of listeners) {
        res.off("finish", onEnd);
        res.off("close", onEnd);
      }
      listeners.clear();
    };
    for (const res of unflushed) {
      // Finish and close both fire for a normal reply; each response counts once.
      const onEnd = () => {
        done.add(res);
        if (done.size < unflushed.length) return;
        settle();
        resume(Effect.void);
      };
      listeners.set(res, onEnd);
      res.once("finish", onEnd);
      res.once("close", onEnd);
    }
    timer = setTimeout(() => {
      settle();
      resume(Effect.void);
    }, timeoutMs);
    timer.unref();
    return Effect.sync(settle);
  });

const requestStartChannel = "http.server.request.start";
const isRequestStart = (
  message: unknown,
): message is { readonly server: unknown; readonly response: ServerResponse } =>
  typeof message === "object" &&
  message !== null &&
  "server" in message &&
  "response" in message &&
  message.response instanceof ServerResponse;

/**
 * Closes the listener and every socket the moment `HttpServer.serve` detaches its handler, BEFORE
 * the route graph's own finalizers run. `HttpRouter.serve` builds its app layer, then attaches the
 * handler, and scope finalizers run in reverse: handler detach, then this, then the routes. Once the
 * handler is detached the platform answers `503 "service unavailable"` on the still-listening
 * socket, and a route finalizer can take seconds (the T3 sidecar stop waits up to 18s). Without
 * this a host that dies at startup keeps answering 503 to browsers and traps a peer launch's
 * port wait (0.7.41 post-MSI repro).
 *
 * `/admin/shutdown` must still reach its client. serve's own finalizer lets the in-flight handler
 * complete, but a small JSON reply calls `res.end()` without awaiting the socket flush, so a
 * backed-up client would see the connection destroyed first. Teardown therefore stops accepting
 * immediately ({@link stopAccepting}, which leaves connections alone), waits (bounded) for replies
 * still flushing, then drops every socket.
 *
 * The response tracker is a `diagnostics_channel` subscription, not a `request` listener. Node
 * publishes `http.server.request.start` from its HTTP parser for every dispatch path (`request`,
 * `checkContinue`, `checkExpectation`), so an `Expect: 100-continue` upload is tracked too, and
 * subscribing attaches nothing to the server's `EventEmitter`. That matters because the platform's
 * startup `503 "service unavailable"` listener stays silent while more than one `request` listener
 * is attached, which would leave requests arriving during startup unanswered. The subscription only
 * records the response, never writes to it, and is removed first thing in teardown.
 */
const socketsClosedAfter =
  (server: Server) =>
  <A, E, R>(routes: Layer.Layer<A, E, R>) =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const pending = new Set<ServerResponse>();
        const onRequestStart = (message: unknown) => {
          if (!isRequestStart(message) || message.server !== server) return;
          const res = message.response;
          pending.add(res);
          const forget = () => pending.delete(res);
          res.once("finish", forget);
          res.once("close", forget);
        };
        subscribe(requestStartChannel, onRequestStart);
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            unsubscribe(requestStartChannel, onRequestStart);
            yield* Effect.sync(() => stopAccepting(server));
            yield* responsesFlushed(pending, responseFlushTimeoutMs);
            yield* closeServerSockets(server);
          }),
        );
      }),
    ).pipe(Layer.provideMerge(routes));

function historicalHttpLive(options: HttpLiveOptions) {
  const server = options.nodeServer ?? createServer();
  const port = () => {
    const address = server.address();
    return address && typeof address !== "string" ? address.port : options.port;
  };
  const identity = requestIdentityLayer({
    port,
    frontendOrigin: Effect.succeed(undefined),
    // TODO: map this historical wrong-Host denial through typed identity failure; today it becomes a fail-closed defect.
    share: {
      read: async () => {
        throw new Refused({
          code: "context.missing",
          door: "historical host",
          reason: "Historical host admits local transport only",
        });
      },
      observe: () => {},
    },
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
  readonly share?: ShareOwner;
  readonly devices?: Devices;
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
  const ReceiptsLive = options.receipts
    ? Layer.succeed(ReceiptExport, options.receipts)
    : ReceiptExport.layer({ host: null, web: null });
  const UpdateLive = Layer.succeed(
    UpdateReader,
    options.updateReader ?? makeInstalledUpdateReader(options.updateFact),
  );
  const nodeServer = options.nodeServer ?? createServer();
  // Both lanes wait for explicit reads until completion or disconnect; upload limits stay intact.
  nodeServer.setTimeout(0);
  const ServerLive = hostServerLayer(nodeServer, options.port);

  const port = () => {
    const address = nodeServer.address();
    return address && typeof address !== "string" ? address.port : options.port;
  };
  const registrations = [
    ...(options.routeRegistrations ?? createRouteRegistrations)({
      loadedFamilies: (...args) => hostLoadedFamilies(`http://127.0.0.1:${port()}`)(...args),
    }),
    // Route-free catalog owners: Work with no Page (ADR 0030 rule 2). Pea's doors list them like any Work.
    ...Object.values(catalogWorkSpecs).map((spec) => ({ spec })),
  ];
  const share =
    options.share ??
    createShare({
      installed: hostOwnership.lane === "installed",
      port,
      run: tailscaleCommand(),
      ...shareIntentFile(hostState()),
    });
  const devices =
    options.devices ?? createDevices(devicesKind.in(hostState(), hostOwnership.serviceName));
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
        devices,
        port,
        telemetry,
        webBuild: hostOwnership.lane === "installed" ? telemetry.stamps.web?.build : undefined,
        frontendOrigin,
        share,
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
  const composition = revit
    ? (options.revitCompositionFactory ?? makeRevitComposition)(
        spa,
        () => `http://127.0.0.1:${port()}`,
        webUrl ? Deferred.isDone(webUrl) : Effect.succeed(true),
      )
    : {
        provider: RevitBridgeLive,
        routes: Layer.mergeAll(
          noRevitBoundary(),
          Layer.unwrap(
            Effect.gen(function* () {
              const { work, retainedCall, nativeBody } = yield* ReadOwner;
              return yield* makeCallRoute(
                undefined,
                { workspace: work.workspace, workReads: work.reads },
                {
                  origin: () => `http://127.0.0.1:${port()}`,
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
        shareRoute(share),
        deviceRoutes(devices),
        mcpRoute(() => `http://127.0.0.1:${port()}`),
        chatBrowserRoutes,
        capturesRoute,
        ...(revit && options.inputs.lane.kind === "live" ? [revitWindowCaptureRoute] : []),
        pagesRoute(undefined, undefined, frontendOrigin, views),
        historyRoutes(reads.history),
        adminShutdownRoute,
        adminWindowRoute,
        ...(revit ? [nativeReceiptsRoute] : []),
        updateRoutes,
        peRoutesLayer(options.routeRegistrations, share, work, reads.invocation),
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
  // The request handler is installed before publishing the claim. Readers and marks close
  // before the bridge; the composing runtime owns receipts beyond all of these resources.
  return ServiceFileLive.pipe(
    Layer.provideMerge(
      HttpRouter.serve(
        AppRoutes.pipe(
          Layer.provide(identity),
          nativeReadRoot(SdkDriverLive, options.inputs),
          socketsClosedAfter(nodeServer),
        ),
        // T3 delegated session IDs exceed the router's default 100-character parameter limit.
        {
          routerConfig: { maxParamLength: maxHeaderSize },
          disableLogger: true,
          middleware: logHttpResponse,
        },
      ).pipe(Layer.provideMerge(ServerLive)),
    ),
    Layer.provide(NodeHttpClient.layerUndici),
    Layer.provide(FamiliesReader.layer),
    Layer.provide(HostDocumentMarks.layer),
    Layer.provide(Layer.succeed(HostLifecycle, options.lifecycle)),
    Layer.provide(UpdateLive),
    Layer.provide(
      ChatBrowser.layer(
        () => [`http://127.0.0.1:${port()}`, share.current().url ?? ""],
        revit && options.inputs.lane.kind === "live" ? views : undefined,
      ),
    ),
    Layer.provide(composition.provider),
    Layer.provide(RunRegistry.layer),
    Layer.provide(CaptureStore.layer()),
    Layer.provide(builtinFileLayer()),
    Layer.provide(PictureCaptureStore.layer()),
    Layer.provide(ReceiptsLive),
    Layer.provide(NodeServices.layer),
  );
}
