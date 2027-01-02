import { NodeHttpServer, NodeWS } from "@effect/platform-node";
import { appRouteByPath } from "@pe/host-contracts/agent";
import { routeManifest } from "@pe/host-contracts/agent/route-manifest";
import { PE_MCP_PATH, PE_SIGN_IN_PATH } from "@pe/host-contracts/contracts";
import type { ServiceHostHandle } from "@positive-energy/sdk-client/pe-service-host";

import { AuthorityDb, RevitFleet } from "@pe/host-core";
import { closeSharedPeDb, sharedPeDb } from "@pe/host-internal/sqlite";
import { peaAgentInstructions } from "@pe/mcps";

import { writeFatalEvidence } from "@pe/runtime/analytics";
import { setRuntimeTraceSink } from "@pe/runtime/trace-port";
import { Context, Deferred, Effect, Exit, FiberSet, Layer, Scope } from "effect";
import { FindMyWay, HttpRouter, HttpServerResponse } from "effect/http";
import { existsSync } from "node:fs";
import { maxHeaderSize, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { readManifestPin, t3ArchiveRevision } from "../scripts/t3-runtime-pin.mjs";
import {
  bindT3ProviderInstances,
  refreshApertureOnStart,
  type T3McpServers,
  type T3ProviderInstances,
} from "./aperture-gateway.ts";
import { bindSharing, type T3Sharing } from "./share-service.ts";
import { createTailnetShare, TAILNET_DOOR_PREFIX, type Tailscale } from "./tailnet-share.ts";
import { makePeAppLayer, resolveWebRoot, RevitBridgeSocket } from "./app.ts";
import { ActivityHistory } from "./activity.ts";
import { createBrowserRelay } from "./browser-relay.ts";
import { createPodJobs, type T3ThreadRun } from "./pod-jobs.ts";
import { requireHostMount } from "./command-registry.ts";
import { desktopHostLayer } from "./compose.ts";
import { captureInstalledConsole } from "./console-log.ts";
import {
  desktopPeDbPath,
  resolveDesktopHostConfig,
  toDesktopCapabilities,
  type DesktopHostConfigValue,
} from "./desktop-config.ts";
import {
  acquireHostServiceClaim,
  claimedServiceAuthority,
  HostLifecycle,
  startCheckoutFrontend,
} from "./host-lifecycle.ts";
import { startInstalledTray } from "./installed-tray.ts";
import {
  isDirectLoopback,
  isLocalConnection,
  type T3McpSession,
  type T3PluginAuthResult,
  type T3PluginMcpClientAuthResult,
  type T3RunLifecycleEvent,
} from "./local/plugin-types.ts";
import { normalizePePath, signInNext } from "./pe-path.ts";
import type { DesktopReadRuntime } from "./reads/desktop-reads.ts";
import { admittedReceiptStamps, ReceiptExport } from "./receipt-export.ts";
import { logHttpResponse } from "./request-log.ts";
import { hostUpdateLifecycle } from "./update-route.ts";

export type {
  T3McpSession,
  T3PluginAuthResult,
  T3RunLifecycleEvent,
  T3RunRef,
} from "./local/plugin-types.ts";
import { pinRefusal } from "./local/revit-transport.ts";

export const peaDroppedT3Tools = [
  "t3_project_list",
  "t3_project_read",
  "t3_project_create",
  "t3_project_update",
  "t3_project_delete",
  "t3_project_clone",
  "t3_thread_import",
  "t3_worktree_status",
  "t3_worktree_list",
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
  "list_issues",
  "read_issue",
  "create_issue",
  "comment_on_issue",
  "set_issue_state",
  "link_issue",
  "unlink_issue",
  "list_thread_issues",
  "device_list",
  "device_open",
  "device_screenshot",
  "device_close",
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
  "t3_theme_read",
  "t3_theme_set",
  "t3_feedback",
  "html_preview",
  "html_render",
] as const;

export interface T3PluginHost {
  registerHttpHandler: (handler: (req: IncomingMessage, res: ServerResponse) => boolean) => void;
  registerWsUpgrade: (
    handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => boolean,
  ) => void;
  authenticateRequest: (req: IncomingMessage) => Promise<T3PluginAuthResult>;
  authenticateMcpClient?: (req: IncomingMessage) => Promise<T3PluginMcpClientAuthResult>;
  registerAgent: (agent: {
    readonly instructions: string;
    readonly claudeAutoCompactThreshold: number;
    readonly droppedT3Tools: ReadonlyArray<string>;
  }) => void;
  registerMcpServer: (spec: { readonly name: string; readonly path: string }) => void;
  resolveMcpSession: (bearer: string) => Promise<T3McpSession | undefined>;
  onRunLifecycle: (cb: (event: T3RunLifecycleEvent) => void) => void;
  hasLiveRun: () => boolean;
  issueDesktopSession: (req: IncomingMessage) => Promise<ReadonlyArray<string> | undefined>;
  onListening: (cb: (info: { host: string; port: number }) => void) => void;
  onShutdown: (cb: () => void | Promise<void>) => void;
  requestShutdown: () => void;
  providerInstances: T3ProviderInstances;
  threads: {
    read: (span: { fromMs: number; toMs: number }) => Promise<unknown>;
    run: T3ThreadRun;
  };
  readonly mcpServers?: T3McpServers;
  readonly sharing?: T3Sharing;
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
  for (const name of ["read", "run"] as const) {
    if (typeof host?.threads?.[name] !== "function") missing.push(`threads.${name}`);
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
  "/pe.d.ts",
  "/instances/readings",
  "/api/revit/receipts",
  "/api/revit/observations",
  "/manifest.json",
  "/manifest.webmanifest",
  "/favicon.ico",
  "/robots.txt",
  "/connect-agent",
  "/.well-known/oauth-protected-resource/pe/mcp",
]);

const PE_HTTP_PREFIXES = [
  "/pe",
  "/work",
  "/pages",
  "/host",
  "/admin",
  "/actions",
  "/runs",
  "/evidence",
  "/captures",
  "/schemas",
  "/assets",
  "/families",
  "/family",
  "/schedules",
  "/demo/instances",
  "/design-system",
] as const;

const ROOT_STATIC_ASSET = /^\/(?!apple-touch-icon)[^/]+\.(?:ico|svg|png|webmanifest|txt)$/i;

const PE_UI_ROUTE_PREFIXES = routeManifest
  .map((route) => route.path)
  .filter((path) => path.length > 1);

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

export function claimsPeWsPath(rawUrl: string | undefined): boolean {
  const pathname = normalizePePath(rawUrl);
  return pathname === "/pe/bridge" || Boolean(pathname?.startsWith("/pe/browser/ws/"));
}

const flatHeaders = (req: IncomingMessage) =>
  Object.fromEntries(
    Object.entries(req.headers).map(([key, value]) => [
      key,
      Array.isArray(value) ? value.join(", ") : value,
    ]),
  );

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

export default async function registerPePlugin(
  host: T3PluginHost,
  configArg?: DesktopHostConfigValue,
  tailscale?: Tailscale,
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
    void shutdownPlugin({ awaitClaim: true }).then(() => host.requestShutdown());
  };

  const boot = Effect.gen(function* () {
    if (config.lane === "installed") {
      const release = captureInstalledConsole(config.rootPath);
      yield* Effect.addFinalizer(() => Effect.sync(release));
    }
    const fatal = (error: Error, origin: string) => {
      const code =
        origin === "unhandledRejection" ? "process.unhandled-rejection" : "process.uncaught";
      writeFatalEvidence(code, error);
      if (claimedExporter) {
        // effect-edge: process-main
        const result = Effect.runSyncExit(
          claimedExporter.recordEffect({ kind: "diagnostic", code }),
        );
        if (Exit.isFailure(result))
          console.error("Could not commit fatal diagnostic", result.cause);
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

    host.registerAgent({
      instructions: peaAgentInstructions,
      claudeAutoCompactThreshold: 300_000,
      droppedT3Tools: peaDroppedT3Tools,
    });
    host.registerMcpServer({ name: "pea", path: PE_MCP_PATH });
    const readRuntime: DesktopReadRuntime = {};
    const coreContext = yield* Layer.build(
      desktopHostLayer(config, {
        readRuntime,
        ports: {
          principalVerifier: {
            port: () => activePort(),
            authenticateRequest: (req) => host.authenticateRequest(req),
            ...(host.authenticateMcpClient
              ? {
                  authenticateMcpClient: (req: IncomingMessage) => host.authenticateMcpClient!(req),
                }
              : {}),
            resolveMcpSession: (bearer) => host.resolveMcpSession(bearer),
            onRunLifecycle: host.onRunLifecycle,
          },
        },
      }),
    );
    const coreLayer = Layer.succeedContext(coreContext);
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
    const isBusyForStop = (): string | false => {
      if (host.hasLiveRun()) return "Pea has a live turn running.";
      return false;
    };
    const updates =
      config.lane === "installed"
        ? yield* hostUpdateLifecycle(
            telemetry,
            () => boundPort || null,
            requestShutdown,
            isBusyForStop,
          ).pipe(Effect.provide(coreLayer))
        : undefined;
    const runTray = yield* FiberSet.makeRuntimePromise();
    const peDb = sharedPeDb(peDbPath);
    const automations = createPodJobs({
      db: peDb,
      machine: config.stateTree(),
      origin: () => `http://127.0.0.1:${activePort()}`,
      runThread: (input) => host.threads.run(input),
    });
    const activity = updates
      ? new ActivityHistory(peDb, undefined, (at) =>
          automations.emitEvent({ kind: "tray.idle", detail: { at } }),
        )
      : undefined;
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
      isBusyForStop,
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
        peaTurns: (span) => host.threads.read(span),
        automations,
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
    const serviceContext = yield* Layer.build(fullServices);
    const serviceLayer = Layer.succeedContext(serviceContext);
    const httpEffect = yield* HttpRouter.toHttpEffect(
      appRoutes.pipe(
        Layer.provide(serviceLayer),
        Layer.provide(
          Layer.succeed(HttpRouter.RouterConfig, {
            // FOOTGUN: the default router also matches /pe/SHARE, //pe/share and /pe/%73hare, which path checks miss.
            ...FindMyWay.strictConfig,
            ignoreTrailingSlash: true,
            maxParamLength: maxHeaderSize,
          }),
        ),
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
      automations,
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
    await shutdownPlugin({ awaitClaim: false });
    throw error;
  }

  const browserRelay = createBrowserRelay(
    (headers) =>
      // effect-edge: process-main
      Effect.runSync(claimedServiceAuthority(runtime.lifecycle))?.(headers) ?? false,
    (launchId) => pinRefusal(config, launchId),
  );

  const tailnet = createTailnetShare(config.stateTree().state, tailscale);

  host.registerHttpHandler((req, res) => {
    if (req.url?.startsWith(TAILNET_DOOR_PREFIX)) {
      const received = tailnet.receive(req);
      if (received === "unknown" || received === "no-sign-in") {
        res.writeHead(404, { "cache-control": "no-store" });
        res.end();
        return true;
      }
      if (received !== "pass") {
        void received.then(() => runtime.requestHandler(req, res));
        return true;
      }
    }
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
    if (pathname === "/pe/browser" || pathname?.startsWith("/pe/browser/")) {
      browserRelay.handleHttp(req, res, port);
      return true;
    }
    if (pathname?.startsWith("/pe/hooks/")) {
      runtime.automations.handleWebhook(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500, { "cache-control": "no-store" });
        res.end();
      });
      return true;
    }
    if (pathname === "/connect-agent" && (req.method === "GET" || req.method === "HEAD")) {
      const search = new URL(req.url!, "http://pe.invalid").search;
      res.writeHead(302, {
        location: `/_t3/connect-agent${search}`,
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
    if (normalizePePath(req.url)?.startsWith("/pe/browser/ws/")) {
      browserRelay.handleUpgrade(req, socket, head, activePort(req));
      return true;
    }
    runtime.upgradeHandler(req, socket, head);
    return true;
  });

  const unbindAperture = bindT3ProviderInstances(
    host.providerInstances,
    host.mcpServers,
    config.stateTree().directory("aperture").path,
  );
  const unbindSharing = bindSharing(tailnet, host.sharing);
  host.onListening(({ port }) => {
    boundPort = port;
    activePort = () => port;
    void tailnet.listening(port);
    if (closed || claimPromise) return;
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
            },
          })
          .pipe(
            Effect.catchCause((cause) => Effect.logWarning("Could not record host startup", cause)),
          ),
      ),
      Effect.tap(({ handle }) =>
        Effect.sync(() => {
          if (process.env.PE_DEV_SUPERVISED === "1" && process.connected)
            process.send?.({
              claimed: handle.serviceFile.instanceId,
              port: handle.serviceFile.port,
            });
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
      closed = true;
      // effect-edge: process-main
      await Effect.runPromise(Deferred.die(runtime.lifecycle.handle, error)).catch(() => {});
      await shutdownPlugin({ awaitClaim: false });
      host.requestShutdown();
    });
  });

  const stopJobs = runtime.automations.start();
  host.onShutdown(async () => {
    stopJobs();
    unbindAperture();
    unbindSharing();
    await tailnet.close();
    await browserRelay.closeAll().catch(() => undefined);
    await shutdownPlugin({ awaitClaim: true });
  });
}
