import { NodeHttpServer, NodeWS } from "@effect/platform-node";
import { appRouteByPath, ROUTE_DIRECTORY } from "@pe/host-contracts/agent";
import { PE_MCP_PATH, PE_SIGN_IN_PATH } from "@pe/host-contracts/contracts";
import type { ServiceHostHandle } from "@pe/host-contracts/node/service-credentials";

import { AuthorityDb, RevitFleet } from "@pe/host-core";
import { closeSharedPeDb, sharedPeDb } from "@pe/host-internal/sqlite";
import { peaAgentInstructions } from "@pe/mcps";
import { linkedCatalog } from "@pe/product-catalog/catalog";
import { writeFatalEvidence } from "@pe/runtime/analytics";
import { setRuntimeTraceSink } from "@pe/runtime/trace-port";
import { Context, Deferred, Effect, Exit, FiberSet, Layer, Scope } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { existsSync } from "node:fs";
import { maxHeaderSize, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { readManifestPin, t3ArchiveRevision } from "../scripts/t3-runtime-pin.mjs";
import {
  bindT3ProviderInstances,
  refreshApertureOnStart,
  type T3ProviderInstances,
} from "./aperture-gateway.ts";
import { makePeAppLayer, resolveWebRoot, RevitBridgeSocket } from "./app.ts";
import { ActivityHistory } from "./activity.ts";
import { requireHostMount } from "./command-registry.ts";
import { desktopHostLayer } from "./compose.ts";
import { captureInstalledConsole } from "./console-log.ts";
import {
  desktopPeDbPath,
  resolveDesktopHostConfig,
  toDesktopCapabilities,
  type DesktopHostConfigValue,
} from "./desktop-config.ts";
import { installedForeignAddins } from "./foreign-addins.ts";
import { acquireHostServiceClaim, HostLifecycle, startCheckoutFrontend } from "./host-lifecycle.ts";
import { startInstalledTray } from "./installed-tray.ts";
import {
  isDirectLoopback,
  isLocalConnection,
  type T3McpSession,
  type T3PluginAuthResult,
  type T3RunLifecycleEvent,
} from "./local/plugin-types.ts";
import { normalizePePath, signInNext } from "./pe-path.ts";
import type { DesktopReadRuntime } from "./reads/desktop-reads.ts";
import { admittedReceiptStamps, ReceiptExport } from "./receipt-export.ts";
import { logHttpResponse } from "./request-log.ts";
import { bindPrivateProcessor, type PrivateProcessor } from "./time/assist.ts";
import { hostUpdateLifecycle } from "./update-route.ts";

export type {
  T3McpSession,
  T3PluginAuthResult,
  T3RunLifecycleEvent,
  T3RunRef,
} from "./local/plugin-types.ts";

/**
 * T3's own tools Pea does not get: projects, worktree reads, pull requests and CI, issues,
 * devices, T3's browser, theme and feedback. Pea keeps every other T3 tool, delegation and
 * conversations above all, and any T3 adds later. T3 hides and refuses these, leaves its guidance
 * about them out of Pea's instructions, and stops at startup on a name it lacks (an upstream
 * rename), so this list cannot silently stop dropping something.
 */
export const peaDroppedT3Tools = [
  // Projects
  "t3_project_list",
  "t3_project_read",
  "t3_project_create",
  "t3_project_update",
  "t3_project_delete",
  "t3_project_clone",
  "t3_thread_import",
  // Worktrees
  "t3_worktree_status",
  "t3_worktree_list",
  // Pull requests and CI
  "link_pull_request",
  "link_pull_requests",
  "unlink_pull_request",
  "unlink_pull_requests",
  "list_thread_pull_requests",
  "watch_pull_request",
  "unwatch_pull_request",
  "write_pull_request_guides",
  "read_pull_request_guide",
  "pull_request_read",
  "pull_request_list",
  "pull_request_create",
  "pull_request_update",
  "pull_request_respond",
  "pull_request_review",
  "pull_request_merge",
  "ci_logs",
  "ci_rerun",
  // Issues
  "list_issues",
  "read_issue",
  "create_issue",
  "comment_on_issue",
  "set_issue_state",
  "link_issue",
  "unlink_issue",
  "list_thread_issues",
  // Devices
  "device_list",
  "device_open",
  "device_screenshot",
  "device_close",
  // T3's browser; Pea browses with `pea browser`
  "preview_status",
  "preview_open",
  "preview_dialog",
  "preview_navigate",
  "preview_resize",
  "preview_set_appearance",
  "preview_snapshot",
  "preview_act",
  "preview_evaluate",
  "preview_wait_for",
  "preview_recording_start",
  "preview_recording_stop",
  "t3_preview_list",
  "t3_preview_close",
  // Theme and feedback
  "t3_theme_read",
  "t3_theme_set",
  "t3_feedback",
] as const;

/**
 * The single-server plugin contract, shared verbatim with the T3 server
 * (`apps/server/src/t3pe/PluginHost.ts` in t3code-pe); Pe imports nothing else of T3's. Pe claims
 * its paths and `/pe/bridge`, asks T3 who a browser request is (`authenticateRequest`) and who a
 * `/pe/mcp` bearer is (`resolveMcpSession`), hears Stop and turn end (`onRunLifecycle`), adds its
 * `pea` MCP server beside `t3-code` (`registerMcpServer`), asks whether a run is live before an
 * automatic update (`hasLiveRun`), mints the local person's T3 session at
 * its sign-in door (`issueDesktopSession`), writes the service receipt on `onListening`, closes
 * `pe.db`, `cache.db`, bridge and MCP sessions on `onShutdown`, and may `requestShutdown`.
 */
export interface T3PluginHost {
  registerHttpHandler: (handler: (req: IncomingMessage, res: ServerResponse) => boolean) => void;
  registerWsUpgrade: (
    handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => boolean,
  ) => void;
  authenticateRequest: (req: IncomingMessage) => Promise<T3PluginAuthResult>;
  registerAgent: (agent: {
    readonly instructions: string;
    readonly claudeAutoCompactThreshold: number;
    /** T3 MCP tools Pea does not get. T3 refuses to start if it lacks one. */
    readonly droppedT3Tools: ReadonlyArray<string>;
  }) => void;
  registerMcpServer: (spec: { readonly name: string; readonly path: string }) => void;
  resolveMcpSession: (bearer: string) => Promise<T3McpSession | undefined>;
  onRunLifecycle: (cb: (event: T3RunLifecycleEvent) => void) => void;
  /** T3's own word that a run it started since boot is not yet terminal: Pea is mid-turn. */
  hasLiveRun: () => boolean;
  issueDesktopSession: (req: IncomingMessage) => Promise<ReadonlyArray<string> | undefined>;
  onListening: (cb: (info: { host: string; port: number }) => void) => void;
  onShutdown: (cb: () => void | Promise<void>) => void;
  requestShutdown: () => void;
  // t3-pe: provider-instance settings seam (Aperture gateway lane); see aperture-gateway.ts.
  providerInstances: T3ProviderInstances;
  // t3-pe: the verified private processor (wave/T1/p3/private-contract.md). Unlike the methods
  // above these stay optional and outside `requiredHostMethods`: the contract says a missing method
  // means no remote option, and the tracked pin lacks them. Local drafting never depends on them.
  privateDestination?: PrivateProcessor["privateDestination"];
  generatePrivate?: PrivateProcessor["generatePrivate"];
}

const requiredHostMethods = [
  "registerHttpHandler",
  "registerWsUpgrade",
  "authenticateRequest",
  "registerAgent",
  "registerMcpServer",
  "resolveMcpSession",
  "onRunLifecycle",
  "hasLiveRun",
  "issueDesktopSession",
  "onListening",
  "onShutdown",
  "requestShutdown",
] as const satisfies readonly (keyof T3PluginHost)[];

function verifyT3PluginHost(
  host: T3PluginHost,
  config: Pick<DesktopHostConfigValue, "sourceRoot" | "installedRoot">,
): void {
  const missing: string[] = requiredHostMethods.filter(
    (name) => typeof host?.[name] !== "function",
  );
  for (const name of ["read", "apply"] as const) {
    if (typeof host?.providerInstances?.[name] !== "function")
      missing.push(`providerInstances.${name}`);
  }
  if (!missing.length) return;

  const root = config.sourceRoot ?? config.installedRoot;
  const { archive } = readManifestPin(root ? join(root, "product.payloads.json") : undefined);
  const revision = t3ArchiveRevision(archive);
  const expected = revision
    ? `p3 ${revision} from product.payloads.json`
    : "p3 pinned by product.payloads.json";
  throw new Error(
    `T3 runtime version mismatch. Pe.Tools expects ${expected}. ` +
      `T3PluginHost is missing: ${missing.join(", ")}. ` +
      "Use the pinned runtime or rebuild your --t3-dir checkout at that revision.",
  );
}

const PE_HTTP_EXACT_PATHS = new Set([
  "/",
  "/find",
  "/call",
  "/feed",
  "/ops",
  "/instances/readings",
  "/api/revit/receipts",
  "/api/revit/observations",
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

// `/apple-touch-icon*.png` is T3's: its own pages name it, and an iOS home-screen shortcut asks for it.
const ROOT_STATIC_ASSET = /^\/(?!apple-touch-icon)[^/]+\.(?:ico|svg|png|webmanifest|txt)$/i;

const PE_UI_ROUTE_PREFIXES = ROUTE_DIRECTORY.map((route) => route.path).filter(
  (path) => path.length > 1,
);

/**
 * Explicit prefix ownership for Pe HTTP routes. NEVER hard-codes T3 exclusions:
 * any path not explicitly claimed by Pe returns `false` so the host server handles it.
 */
export function claimsPeHttpPath(rawUrl: string | undefined): boolean {
  const pathname = normalizePePath(rawUrl);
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
  return normalizePePath(rawUrl) === "/pe/bridge";
}

const flatHeaders = (req: IncomingMessage) =>
  Object.fromEntries(
    Object.entries(req.headers).map(([key, value]) => [
      key,
      Array.isArray(value) ? value.join(", ") : value,
    ]),
  );

/**
 * Pe's sign-in door. Only the local person's own page load is let through: a GET navigation from
 * this page or the address bar, on the direct loopback (`isDirectLoopback`: loopback peer, no
 * forwarding header, Host exactly `127.0.0.1:<port>`), with no other origin. That request gets T3's
 * owner session as a `SameSite=Strict` cookie on the redirect and nothing else: no token in the
 * URL, body or `Location`. Anything else lands on the same page without one, and pairs there.
 */
export async function signInDoor(
  host: Pick<T3PluginHost, "authenticateRequest" | "issueDesktopSession">,
  req: IncomingMessage,
  res: ServerResponse,
  port: number,
): Promise<void> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { allow: "GET, HEAD", "cache-control": "no-store" });
    res.end();
    return;
  }
  const next = signInNext(new URL(req.url ?? "/", "http://pe.invalid").searchParams.get("next"));
  const headers = flatHeaders(req);
  const local =
    req.method === "GET" &&
    isDirectLoopback(headers, req.socket.remoteAddress, port) &&
    (headers["sec-fetch-site"] === "same-origin" || headers["sec-fetch-site"] === "none") &&
    headers["sec-fetch-mode"] === "navigate" &&
    (headers.origin === undefined || headers.origin === `http://127.0.0.1:${port}`);
  let cookies: ReadonlyArray<string> | undefined;
  if (local) {
    const held = await host.authenticateRequest(req).catch(() => undefined);
    // An owner session already rides this request: nothing new to mint.
    if (held?.kind !== "authenticated" || held.role !== "owner")
      cookies = await host.issueDesktopSession(req).catch(() => undefined);
  }
  res.writeHead(303, {
    location: next,
    "cache-control": "no-store",
    ...(cookies?.length ? { "set-cookie": [...cookies] } : {}),
    ...(local ? {} : { "x-pe-refusal": "sign-in.not-local" }),
  });
  res.end();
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
 * Mount the full Pe Host Effect runtime (`pe.db`, `cache.db` + CAS, `@pe/mcps` at `/pe/mcp`,
 * `WS /pe/bridge`, `/host/status`, `/find`, Pe API & SPA) onto `T3PluginHost`.
 */
export default async function registerPePlugin(
  host: T3PluginHost,
  configArg?: DesktopHostConfigValue,
): Promise<void> {
  const stamps = admittedReceiptStamps();
  const config =
    configArg ?? resolveDesktopHostConfig(process.argv, { buildStamp: stamps.host?.build ?? null });
  const pluginScope = Scope.makeUnsafe();
  const requestScope = Scope.forkUnsafe(pluginScope, "parallel");
  let boundPort = 0;
  let activePort = (req?: IncomingMessage) => boundPort || req?.socket.localPort || 0;
  let claimedExporter: ReceiptExport["Service"] | undefined;
  let claimPromise: Promise<void> | undefined;
  let closed = false;
  let shutdownPromise: Promise<void> | undefined;

  const peDbPath = desktopPeDbPath(config);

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
    if (config.lane === "installed") {
      const release = captureInstalledConsole(config.rootPath);
      yield* Effect.addFinalizer(() => Effect.sync(release));
    }
    // T3 owns fatal exit. Observing preserves local evidence and Node's fatal handling.
    const fatal = (error: Error, origin: string) => {
      const code =
        origin === "unhandledRejection" ? "process.unhandled-rejection" : "process.uncaught";
      writeFatalEvidence(code, error);
      if (claimedExporter) {
        // Node exits after the monitor returns. Commit locally under SQLite's bounded busy timeout.
        // effect-edge: process-main
        const result = Effect.runSyncExit(
          claimedExporter.recordEffect({ kind: "diagnostic", code }),
        );
        if (Exit.isFailure(result))
          console.error("Could not commit fatal diagnostic", result.cause);
        // Give the exporter's bounded drain any time the outer server allows before exit.
        void claimedExporter
          .close()
          .catch((error) => console.error("Fatal telemetry drain failed", error));
      }
    };
    process.on("uncaughtExceptionMonitor", fatal);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => process.off("uncaughtExceptionMonitor", fatal)),
    );
    if (config.lane === "dev" && process.env.PE_RUNTIME_TRACE === "1") {
      const release = setRuntimeTraceSink((event) =>
        process.stdout.write("pe-runtime-trace " + JSON.stringify(event) + "\n"),
      );
      yield* Effect.addFinalizer(() => Effect.sync(release));
    }
    verifyT3PluginHost(host, config);
    linkedCatalog();
    // Process-wide, before the first provider session. Document and selection stay in pe_find.
    // Each conversation starts in its own T3 No project folder under T3's base directory, which
    // T3 refuses to offer inside a Git checkout; Pe names no working folder.
    host.registerAgent({
      instructions: peaAgentInstructions,
      claudeAutoCompactThreshold: 300_000,
      droppedT3Tools: peaDroppedT3Tools,
    });
    host.registerMcpServer({ name: "pea", path: PE_MCP_PATH });
    const readRuntime: DesktopReadRuntime = {};
    // Build the single `@pe/host-core` + desktop ports graph ONCE in pluginScope.
    // `PrincipalVerifier` wraps T3's `authenticateRequest`, `resolveMcpSession`, and `onRunLifecycle`,
    // feeding core's `RunRegistry` Stop subscription automatically.
    const coreContext = yield* Layer.build(
      desktopHostLayer(config, {
        readRuntime,
        ports: {
          principalVerifier: {
            port: () => activePort(),
            authenticateRequest: (req) => host.authenticateRequest(req),
            resolveMcpSession: (bearer) => host.resolveMcpSession(bearer),
            onRunLifecycle: host.onRunLifecycle,
          },
        },
      }),
    );
    const coreLayer = Layer.succeedContext(coreContext);
    // Verify pe.db WAL is alive at plugin boot before serving requests.
    yield* Context.get(coreContext, AuthorityDb).fence;

    const telemetry = Context.get(
      yield* Layer.build(ReceiptExport.layer(stamps).pipe(Layer.provide(coreLayer))),
      ReceiptExport,
    );
    const handle = yield* Deferred.make<ServiceHostHandle>();
    const webUrl =
      config.lane === "dev" && process.env.PE_DEV_FRONTEND === "1"
        ? yield* Deferred.make<string>()
        : undefined;
    const webRoot = resolveWebRoot(config);
    const hasWebRoot = Boolean(webRoot && existsSync(webRoot));
    const updates =
      config.lane === "installed"
        ? yield* hostUpdateLifecycle(config, telemetry, () => boundPort || null, requestShutdown)
        : undefined;
    const runTray = yield* FiberSet.makeRuntimePromise();
    const activity = updates ? new ActivityHistory(sharedPeDb(peDbPath)) : undefined;
    const lifecycle: HostLifecycle["Service"] = {
      handle,
      onClaimRefused: async (_reason, claim) => {
        await telemetry.record({
          kind: "usage",
          event: "host_fault",
          counters: {
            faultCode: "claim.refused",
            routeCode: "host",
            claimAttempts: claim.claimAttempts,
            claimMs: claim.claimMs,
          },
        });
      },
      startTray: updates
        ? (claimed) =>
            startInstalledTray(
              claimed,
              { fleet: Context.get(coreContext, RevitFleet), telemetry, run: runTray, activity },
              process.env.PE_TOOLS_SHOW_TRAY === "1",
              updates.recovering?.requestId,
              updates.requestId,
            )
        : undefined,
      requestShutdown: () => {
        if (process.connected && process.env.PE_DEV_SUPERVISED === "1") process.send?.("retired");
        requestShutdown();
      },
    };

    const { routes, services } = makePeAppLayer(
      {
        config,
        coreLayer,
        readRuntime,
        capabilities: toDesktopCapabilities(config),
        lifecycle,
        updateReader: updates?.reader,
        peaActive: () => host.hasLiveRun(),
        receipts: telemetry,
        activity,
        webRoot,
        webUrl,
      },
      () => activePort(),
    );
    const appRoutes = hasWebRoot || webUrl ? routes : Layer.mergeAll(routes, fallbackFindRoute);
    const fullServices = services.pipe(
      Layer.provideMerge(Layer.mergeAll(NodeHttpServer.layerHttpServices, coreLayer)),
    );
    // Build the entire Pe Host service graph ONCE in pluginScope so AuthorityDb (pe.db),
    // CacheDb (cache.db), RevitFleet, ActionJournal, and HostLifecycle share one owner and lifetime.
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

    if (config.lane === "dev" && process.env.PE_DEV_SUPERVISED === "1") {
      process.once("disconnect", requestShutdown);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => process.off("disconnect", requestShutdown)),
      );
      if (!process.connected) setImmediate(requestShutdown);
    }
    return {
      requestHandler,
      upgradeHandler,
      lifecycle,
      serviceLayer,
      telemetry,
      postUpdate: Boolean(updates?.recovering),
      webUrl,
    };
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
    const pathname = normalizePePath(req.url);
    const port = activePort(req);
    // A typed localhost address is a shortcut to the one browser origin. Never
    // sign in here or redirect API calls, embeds, or forwarded traffic.
    if (
      req.method === "GET" &&
      req.headers.host === `localhost:${port}` &&
      req.headers["sec-fetch-mode"] === "navigate" &&
      req.headers["sec-fetch-dest"] === "document" &&
      req.headers["sec-fetch-site"] === "none" &&
      !req.headers.origin &&
      isLocalConnection(flatHeaders(req), req.socket.remoteAddress) &&
      pathname &&
      (pathname === "/" || appRouteByPath(pathname))
    ) {
      const search = new URL(req.url!, "http://pe.invalid").search;
      res.writeHead(303, {
        location: `http://127.0.0.1:${port}${pathname}${search}`,
        "cache-control": "no-store",
      });
      res.end();
      return true;
    }
    if (pathname === PE_SIGN_IN_PATH) {
      signInDoor(host, req, res, activePort(req)).catch(() => {
        if (!res.headersSent) res.writeHead(500, { "cache-control": "no-store" });
        res.end();
      });
      return true;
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

  const unbindAperture = bindT3ProviderInstances(host.providerInstances);
  const unbindProcessor = bindPrivateProcessor(host);
  host.onListening(({ port }) => {
    boundPort = port;
    activePort = () => port;
    if (closed || claimPromise) return;
    // Write the exact schemaVersion 3 service receipt file on bind so Pe.Host.Tray,
    // Pe.App, Edge PWA, and @pe/browser attach cleanly with zero tray rewrites.
    const claim = acquireHostServiceClaim(port, Math.round(process.uptime() * 1000)).pipe(
      Effect.tap(({ handle }) =>
        Effect.sync(() => {
          claimedExporter = runtime.telemetry;
          void refreshApertureOnStart(
            (line) => console.info(`pe-plugin: ${line}`),
            config.lane === "installed" ? handle.serviceFile.version : undefined,
            (counters) => {
              void runtime.telemetry
                .record({ kind: "usage", event: "provider_setup", counters })
                .catch(() => {});
            },
          ).catch((error) => console.warn("pe-plugin: Aperture setup failed", error));
        }),
      ),
      Effect.tap(({ claim }) =>
        runtime.telemetry
          .recordEffect({
            kind: "usage",
            event: "app_boot",
            counters: {
              ...claim,
              postUpdate: runtime.postUpdate,
              ...(config.lane === "installed" ? installedForeignAddins(config) : {}),
            },
          })
          .pipe(
            Effect.catchCause((cause) => Effect.logWarning("Could not record host startup", cause)),
          ),
      ),
      Effect.tap(({ handle }) =>
        Effect.sync(() => {
          if (process.env.PE_DEV_SUPERVISED === "1" && process.connected)
            process.send?.({ claimed: handle.serviceFile.instanceId });
        }),
      ),
      Effect.tap(({ handle }) =>
        runtime.webUrl
          ? startCheckoutFrontend(config, handle, runtime.webUrl, requestShutdown)
          : Effect.void,
      ),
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

  host.onShutdown(async () => {
    unbindAperture();
    unbindProcessor();
    await shutdownPlugin({ awaitClaim: true });
  });
}
