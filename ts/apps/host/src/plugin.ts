import { NodeHttpServer, NodeWS } from "@effect/platform-node";
import { appRouteByPath, ROUTE_DIRECTORY } from "@pe/agent-contracts";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";
import { linkedCatalog } from "@pe/mcps/product-catalog";
import { Context, Deferred, Effect, Exit, Layer, Scope } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { existsSync } from "node:fs";
import { maxHeaderSize, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { prepareAgentDirectory } from "./agent-directory.ts";
import { makePeAppLayer, resolveWebRoot, RevitBridgeSocket } from "./app.ts";
import { requireHostMount } from "./command-registry.ts";
import { acquireHostServiceClaim, HostLifecycle } from "./host-lifecycle.ts";
import { hostCapabilities, hostOwnership, hostPeDb, hostState } from "./host-ownership.ts";
import { hostInputs, hostUpdateLifecycle, openJournal } from "./host-program.ts";
import { startInstalledTray } from "./installed-tray.ts";
import {
  bindT3ProviderInstances,
  refreshApertureOnStart,
  type T3ProviderInstances,
} from "./aperture-gateway.ts";
import { admittedReceiptStamps, ReceiptExport } from "./receipt-export.ts";
import { ActionJournalService } from "./receipt-services.ts";
import type { T3PluginAuthResult } from "./request-identity.ts";
import { logHttpResponse } from "./request-log.ts";

export type { T3PluginAuthResult } from "./request-identity.ts";

/**
 * Frozen single-server plugin contract shared verbatim with the T3 host server.
 * Pe registers explicit prefix HTTP and WS handlers, delegates authentication through
 * `authenticateRequest`, writes the `schemaVersion 3` service receipt on `onListening`,
 * cleanly closes `pe.db`, `cache.db`, bridge, and MCP sessions on `onShutdown`, and can
 * ask the outer server to shut down via `requestShutdown` on `/admin/shutdown` or claim refusal.
 */
export interface T3PluginHost {
  registerHttpHandler: (handler: (req: IncomingMessage, res: ServerResponse) => boolean) => void;
  registerWsUpgrade: (
    handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => boolean,
  ) => void;
  authenticateRequest: (req: IncomingMessage) => Promise<T3PluginAuthResult>;
  onListening: (cb: (info: { host: string; port: number }) => void) => void;
  onShutdown: (cb: () => void | Promise<void>) => void;
  requestShutdown: () => void;
  // t3-pe: provider-instance settings seam (Aperture gateway lane); see aperture-gateway.ts.
  providerInstances: T3ProviderInstances;
}

const PE_HTTP_EXACT_PATHS = new Set([
  "/",
  "/find",
  "/mcp",
  "/call",
  "/feed",
  "/ops",
  "/instances/readings",
  "/change-picture",
  "/api/revit/receipts",
  "/manifest.json",
  "/manifest.webmanifest",
  "/favicon.ico",
  "/robots.txt",
]);

const PE_HTTP_PREFIXES = [
  "/pe",
  "/work",
  "/pages",
  "/host",
  "/admin",
  "/actions",
  "/captures",
  "/schemas",
  "/assets",
  "/families",
  "/family",
  "/schedules",
  "/demo/instances",
  "/design-system",
] as const;

const ROOT_STATIC_ASSET = /^\/[^/]+\.(?:ico|svg|png|webmanifest|txt)$/i;

const PE_UI_ROUTE_PREFIXES = ROUTE_DIRECTORY.map((route) => route.path).filter(
  (path) => path.length > 1,
);

function normalizePathname(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  const query = rawUrl.indexOf("?");
  const rawPath = query >= 0 ? rawUrl.slice(0, query) : rawUrl;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  const collapsed = decoded.replaceAll("\\", "/").replace(/\/{2,}/g, "/");
  if (!collapsed.startsWith("/")) return null;
  return collapsed.length > 1 && collapsed.endsWith("/") ? collapsed.slice(0, -1) : collapsed;
}

/**
 * Explicit prefix ownership for Pe HTTP routes. NEVER hard-codes T3 exclusions:
 * any path not explicitly claimed by Pe returns `false` so the host server handles it.
 */
export function claimsPeHttpPath(rawUrl: string | undefined): boolean {
  const pathname = normalizePathname(rawUrl);
  if (!pathname) return false;
  if (PE_HTTP_EXACT_PATHS.has(pathname)) return true;
  if (ROOT_STATIC_ASSET.test(pathname)) return true;
  for (const prefix of PE_HTTP_PREFIXES) {
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) return true;
  }
  if (appRouteByPath(pathname)) return true;
  for (const uiPrefix of PE_UI_ROUTE_PREFIXES) {
    if (pathname === uiPrefix || pathname.startsWith(`${uiPrefix}/`)) return true;
  }
  return false;
}

/** Explicit WebSocket upgrade ownership: Pe claims ONLY `/pe/bridge`. */
export function claimsPeWsPath(rawUrl: string | undefined): boolean {
  return normalizePathname(rawUrl) === "/pe/bridge";
}

const fallbackFindRoute = HttpRouter.add(
  ...requireHostMount("GET", "/find", "Reading").address,
  () =>
    Effect.succeed(
      HttpServerResponse.text(
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Pe Find</title></head><body><div id="pe-find-root"></div></body></html>',
        {
          contentType: "text/html; charset=utf-8",
          headers: { "cache-control": "no-cache" },
        },
      ),
    ),
);

/**
 * Mount the full Pe Host Effect runtime (`pe.db`, `cache.db` + CAS, `@pe/mcps` at `/pe/mcp` & `/mcp`,
 * `WS /pe/bridge`, `/host/status`, `/find`, Pe API & SPA) onto `T3PluginHost`.
 */
export default async function registerPePlugin(host: T3PluginHost): Promise<void> {
  linkedCatalog();
  prepareAgentDirectory();

  const pluginScope = Scope.makeUnsafe();
  const requestScope = Scope.forkUnsafe(pluginScope, "parallel");
  let boundPort = 0;
  let activePort = (req?: IncomingMessage) => boundPort || req?.socket.localPort || 0;
  let claimPromise: Promise<void> | undefined;
  let closed = false;
  let shutdownPromise: Promise<void> | undefined;

  const peDbPath = join(hostState().directory("host", hostOwnership.serviceName).path, "pe.db");

  const shutdownPlugin = (options?: { awaitClaim?: boolean }): Promise<void> => {
    closed = true;
    if (!shutdownPromise) {
      shutdownPromise = (async () => {
        if (options?.awaitClaim && claimPromise) await claimPromise.catch(() => {});
        // effect-edge: process-main
        await Effect.runPromise(Scope.close(pluginScope, Exit.void)).catch((error) => {
          console.error("pe-plugin: scope close failed", error);
        });
        closeSharedPeDb(peDbPath);
      })();
    }
    return shutdownPromise;
  };

  const requestShutdown = () => {
    if (closed) return;
    // The Tray must drain before T3 exits Node. T3's listener can close while the Pe scope
    // is still releasing its children, so finish the owned service shutdown first.
    void shutdownPlugin({ awaitClaim: true }).then(() => host.requestShutdown());
  };

  const boot = Effect.gen(function* () {
    const stamps = admittedReceiptStamps();
    const inputs = yield* hostInputs(stamps.host, { kind: "live", capture: "off" });
    const journalCtx = yield* openJournal(stamps.host);
    Context.get(journalCtx, ActionJournalService).bindInputContext(inputs);
    // Open pe.db WAL eagerly at plugin boot so the DB handle is verified alive before serving.
    hostPeDb();
    const telemetry = Context.get(
      yield* Layer.build(
        ReceiptExport.layer(stamps).pipe(Layer.provide(Layer.succeedContext(journalCtx))),
      ),
      ReceiptExport,
    );
    const latch = yield* Deferred.make<void>();
    const handle =
      yield* Deferred.make<import("@pe/host-contracts/pe-service-host").ServiceHostHandle>();
    const webRoot = resolveWebRoot();
    const hasWebRoot = Boolean(webRoot && existsSync(webRoot));
    const updates =
      hostOwnership.lane === "installed"
        ? yield* hostUpdateLifecycle(telemetry, () => boundPort || null, requestShutdown)
        : undefined;
    const lifecycle: HostLifecycle["Service"] = {
      latch,
      handle,
      startTray: updates
        ? (claimed) =>
            startInstalledTray(claimed, false, updates.recovering?.requestId, updates.requestId)
        : undefined,
      requestShutdown,
    };

    const { routes, services } = makePeAppLayer(
      {
        inputs,
        port: 0,
        capabilities: hostCapabilities,
        authenticateRequest: host.authenticateRequest,
        lifecycle,
        updateReader: updates?.reader,
        receipts: telemetry,
        webRoot,
      },
      () => activePort(),
    );
    const appRoutes = hasWebRoot ? routes : Layer.mergeAll(routes, fallbackFindRoute);
    const fullServices = services.pipe(
      Layer.provideMerge(
        Layer.mergeAll(NodeHttpServer.layerHttpServices, Layer.succeedContext(journalCtx)),
      ),
    );
    // Build the entire Pe Host service graph ONCE in pluginScope so CaptureStore (cache.db),
    // ActionJournal (pe.db), RevitBridge, and HostLifecycle share a single owner and lifetime.
    const serviceContext = yield* Layer.build(fullServices);
    const serviceLayer = Layer.succeedContext(serviceContext);
    const httpEffect = yield* HttpRouter.toHttpEffect(
      appRoutes.pipe(
        Layer.provide(serviceLayer),
        Layer.provide(Layer.succeed(HttpRouter.RouterConfig, { maxParamLength: maxHeaderSize })),
      ),
    );

    const wss = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new NodeWS.WebSocketServer({
            noServer: true,
            WebSocket: RevitBridgeSocket,
          }),
      ),
      (server) =>
        Effect.callback<void>((resume) => {
          for (const client of server.clients) client.close(1001);
          server.close(() => resume(Effect.void));
        }),
    );

    const requestHandler = yield* NodeHttpServer.makeHandler(httpEffect, {
      scope: requestScope,
      middleware: logHttpResponse,
    }).pipe(Effect.provide(serviceLayer));

    const upgradeHandler = yield* NodeHttpServer.makeUpgradeHandler(
      Effect.succeed(wss),
      httpEffect,
      {
        scope: requestScope,
        middleware: logHttpResponse,
      },
    ).pipe(Effect.provide(serviceLayer));

    return { requestHandler, upgradeHandler, lifecycle, serviceLayer };
  }).pipe(Scope.provide(pluginScope));

  const runBoot = () =>
    // effect-edge: process-main
    Effect.runPromise(boot);
  let runtime: Awaited<ReturnType<typeof runBoot>>;
  try {
    runtime = await runBoot();
  } catch (error) {
    // Ensure partial boot never leaks SQLite handles (pe.db / cache.db) on Windows (L1).
    await shutdownPlugin({ awaitClaim: false });
    throw error;
  }

  host.registerHttpHandler((req, res) => {
    if (!claimsPeHttpPath(req.url)) return false;
    if (closed) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Pe host plugin is shutting down." }));
      return true;
    }
    if (!boundPort && req.socket.localPort) {
      const detected = req.socket.localPort;
      activePort = () => boundPort || detected;
    }
    runtime.requestHandler(req, res);
    return true;
  });

  host.registerWsUpgrade((req, socket, head) => {
    if (!claimsPeWsPath(req.url)) return false;
    if (closed) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n", () => {
        socket.destroy();
      });
      return true;
    }
    if (!boundPort && req.socket.localPort) {
      const detected = req.socket.localPort;
      activePort = () => boundPort || detected;
    }
    runtime.upgradeHandler(req, socket, head);
    return true;
  });

  host.onListening(({ port }) => {
    boundPort = port;
    activePort = () => port;
    if (closed) return;
    // Write the exact schemaVersion 3 service receipt file on bind so Pe.Host.Tray,
    // Pe.App, Edge PWA, and @pe/browser attach cleanly with zero tray rewrites.
    const claim = acquireHostServiceClaim(port).pipe(
      Effect.provide(runtime.serviceLayer),
      Scope.provide(pluginScope),
      Effect.asVoid,
    );
    // effect-edge: process-main
    claimPromise = Effect.runPromise(claim);
    void claimPromise.catch(async (error) => {
      console.error("pe-plugin: service claim failed", error);
      // Never allow two hosts to serve one lane: stop accepting Pe requests immediately,
      // release scopes + pe.db/cache.db, and request outer server shutdown (S2).
      closed = true;
      // effect-edge: process-main
      await Effect.runPromise(Deferred.die(runtime.lifecycle.handle, error)).catch(() => {});
      await shutdownPlugin({ awaitClaim: false });
      host.requestShutdown();
    });
  });

  const unbindAperture = bindT3ProviderInstances(host.providerInstances);
  void refreshApertureOnStart((line) => console.info(`pe-plugin: ${line}`));
  host.onShutdown(async () => {
    unbindAperture();
    await shutdownPlugin({ awaitClaim: true });
  });
}
