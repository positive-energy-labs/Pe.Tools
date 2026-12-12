import { serviceFilePath } from "@pe/host-contracts/node/service-credentials";
import type { ServiceFile, ServiceHostHandle } from "@pe/host-contracts/node/service-credentials";
import {
  ActionJournal,
  AuthorityDb,
  CheckpointHistory,
  ContentStore,
  FactClock,
  HeavyReadCache,
  HomeRead,
  HomesService,
  ReadDoor,
  RevitFleet,
  RevitRead,
  RunRegistry,
  WorkRead,
  WorkRoutes,
  WorkWrite,
} from "@pe/host-core";
import { execHostFile } from "@pe/host-internal/host-child";
import { linkedCatalog } from "@pe/product-catalog/catalog";
import { Context, Deferred, Effect, Layer, Option, type Scope } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { makeHttpLive, resolveWebRoot } from "./app.ts";
import type { ClaimTelemetry } from "./claim-telemetry.ts";
import { desktopHostLayer, type DesktopHostOptions } from "./compose.ts";
import {
  DesktopHostConfig,
  resolveDesktopHostConfig,
  toDesktopCapabilities,
  type DesktopHostConfigValue,
} from "./desktop-config.ts";
import { installedForeignAddins } from "./foreign-addins.ts";
import { openWindow, prepareHostBinding, resolveHostVersion } from "./host-lifecycle.ts";
import { httpProblems } from "./http-problems.ts";
import { installedTrayArguments, startInstalledTray, trayExecutable } from "./installed-tray.ts";
import { MachineOwner } from "./machine.ts";
import {
  addCapabilityIconRoutes,
  addPeHttpRoutes,
  peOwnerHandler,
  type HostWork,
  type PeInvocationFactory,
} from "./pe-routes.ts";
import { makeHostPeRoutes } from "./pe-services.ts";
import type { DesktopReadRuntime } from "./reads/desktop-reads.ts";
import {
  admittedReceiptStamps,
  ReceiptExport,
  recordUpdateFact,
  type ReceiptExporter,
} from "./receipt-export.ts";
import { bindShellInventory } from "./session-inventory.ts";
import { UpdateReader } from "./update-reader.ts";
import { makeInstalledUpdateReader } from "./update-route.ts";
import { readUpdateTimings } from "./update-timings.ts";

/** Let the SDK handoff outlive the serving process, while the Tray records its resume route. */
export const hostUpdateLifecycle = Effect.fn("HostUpdates.lifecycle")(function* (
  config: Pick<DesktopHostConfigValue, "rootPath" | "serviceName">,
  telemetry: ReceiptExport["Service"],
  boundPort: () => number | null,
  shutdown: () => void,
) {
  const handoff = yield* Deferred.make<{ requestId: string; warningMs: number }>();
  let requestId: string | null = null;
  const serviceFile = serviceFilePath(config.rootPath, config.serviceName);
  const reader = makeInstalledUpdateReader(
    (fact) =>
      recordUpdateFact(telemetry, fact, (receipt) => readUpdateTimings(receipt, serviceFile)),
    (requestId, warningMs) =>
      void Deferred.doneUnsafe(handoff, Effect.succeed({ requestId, warningMs })),
    boundPort,
  );
  yield* Effect.forkScoped(
    Deferred.await(handoff).pipe(
      Effect.flatMap((handoff) =>
        Effect.sleep(500 + handoff.warningMs).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              requestId = handoff.requestId;
              reader.stopping();
            }),
          ),
          Effect.andThen(Effect.sleep(500)),
          Effect.andThen(Effect.sync(shutdown)),
        ),
      ),
    ),
  );
  return { reader, recovering: reader.resumeHandoff(), requestId: () => requestId };
});

/** The shared host lifecycle used by both installed startup and source web development. */
export const hostProgram = (
  web?: (
    handle: ServiceHostHandle,
    ready: Deferred.Deferred<string>,
  ) => Effect.Effect<never, Error, Scope.Scope>,
  onShutdown?: () => void,
  configArg?: DesktopHostConfigValue,
  hostOptions?: DesktopHostOptions,
  onExporter?: (exporter: ReceiptExporter) => void,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      linkedCatalog();
      const stamps = admittedReceiptStamps();
      const config =
        configArg ??
        resolveDesktopHostConfig(process.argv, { buildStamp: stamps.host?.build ?? null });
      const readRuntime: DesktopReadRuntime = hostOptions?.readRuntime ?? {};
      // One scoped composition root for the entire host lifetime (`CoreServices` + `DesktopPorts`).
      const coreContext = yield* Layer.build(
        desktopHostLayer(config, { ...hostOptions, readRuntime }),
      );
      const coreLayer = Layer.succeedContext(coreContext);
      const telemetry = Context.get(
        yield* Layer.build(ReceiptExport.layer(stamps).pipe(Layer.provide(coreLayer))),
        ReceiptExport,
      );
      onExporter?.(telemetry);
      const open = process.argv.includes("--open");
      const showTray = process.argv.includes("--show-tray");
      if (showTray && config.lane !== "installed")
        throw Error("Use tools/dev-tray.ps1 to show the checkout tray.");
      const reuse = async (incumbent: ServiceFile) => {
        console.log(
          `pe-host service '${config.serviceName}' already serving on ${incumbent.port} (pid ${incumbent.pid})`,
        );
        if (open) await openWindow(incumbent.port);
        if (showTray)
          await execHostFile(trayExecutable(), installedTrayArguments(incumbent, true), {
            windowsHide: true,
            timeout: 10_000,
          });
      };
      let boundPort: number | null = null;
      const latch = yield* Deferred.make<void>();
      const updates =
        config.lane === "installed"
          ? yield* hostUpdateLifecycle(
              config,
              telemetry,
              () => boundPort,
              () => void Deferred.doneUnsafe(latch, Effect.void),
            )
          : undefined;
      const recovering = updates?.recovering;
      const binding = yield* Effect.promise(() =>
        prepareHostBinding(open, resolveHostVersion(), undefined, undefined, recovering?.port),
      );
      if (typeof binding !== "number") {
        yield* Effect.promise(() => reuse(binding));
        return;
      }
      const port = binding;

      const handle = yield* Deferred.make<ServiceHostHandle>();
      // `onBound` publishes the claim's measurements before it resolves `handle`.
      let claimMeasured: ClaimTelemetry | null = null;
      yield* Effect.forkScoped(
        Deferred.await(handle).pipe(
          Effect.andThen(
            Effect.tryPromise({
              try: () =>
                telemetry.record({
                  kind: "usage",
                  event: "app_boot",
                  counters: {
                    ...(config.lane === "installed" ? installedForeignAddins() : {}),
                    ...claimMeasured,
                    postUpdate: Boolean(recovering),
                  },
                }),
              catch: String,
            }).pipe(
              Effect.catch((error) => Effect.logWarning(`Could not record host startup: ${error}`)),
            ),
          ),
        ),
      );
      const webUrl = web ? yield* Deferred.make<string>() : undefined;
      const HttpLive = makeHttpLive({
        config,
        coreLayer,
        readRuntime,
        port,
        webUrl,
        capabilities: toDesktopCapabilities(config),
        lifecycle: {
          latch,
          handle,
          onBound: (port, claim) => {
            boundPort = port;
            claimMeasured = claim;
          },
          onClaimRefused: async (_reason, claim) => {
            await telemetry.record({
              kind: "usage",
              event: "host_fault",
              counters: {
                routeCode: "host",
                faultCode: "claim.refused",
                claimAttempts: claim.claimAttempts,
                claimMs: claim.claimMs,
              },
            });
          },
          startTray:
            config.lane === "installed"
              ? (handle) =>
                  startInstalledTray(handle, showTray, recovering?.requestId, updates?.requestId)
              : undefined,
        },
        updateReader: updates?.reader,
        receipts: telemetry,
        webRoot: resolveWebRoot(),
      });

      yield* Effect.forkScoped(
        Deferred.await(latch).pipe(
          Effect.andThen(Effect.sync(() => setTimeout(() => process.exit(0), 22_000).unref())),
        ),
      );

      console.log(`pe-host binding http://127.0.0.1:${port || "dynamic"}`);
      if (open)
        // Open only once the claim holds, on the port the service file names.
        yield* Effect.forkScoped(
          Deferred.await(handle).pipe(
            Effect.tap((claimed) => Effect.promise(() => openWindow(claimed.serviceFile.port))),
          ),
        );
      const frontend =
        web && webUrl
          ? Effect.flatMap(Deferred.await(handle), (claimed) => web(claimed, webUrl))
          : Effect.never;
      yield* Effect.raceFirst(
        Effect.raceFirst(
          Layer.launch(HttpLive).pipe(
            Effect.provideContext(coreContext),
            Effect.catchTag("ServeError", (error) => {
              const cause = error.cause;
              if (
                config.lane !== "installed" ||
                typeof cause !== "object" ||
                cause === null ||
                !("code" in cause) ||
                cause.code !== "EADDRINUSE"
              )
                return Effect.fail(error);
              // A listener won between census and bind. Re-read it, never retry the bind.
              return Effect.promise(() => prepareHostBinding(open, resolveHostVersion())).pipe(
                Effect.flatMap((incumbent) =>
                  typeof incumbent === "number"
                    ? Effect.fail(error)
                    : Effect.promise(() => reuse(incumbent)),
                ),
              );
            }),
          ),
          frontend,
        ),
        Deferred.await(latch).pipe(Effect.tap(() => Effect.sync(() => onShutdown?.()))),
      );
    }),
  );

/** {@link makeHostPeRoutes} on the host's router, wired onto `@pe/host-core` services directly. */
export const peRoutesLayer = (
  registrationsFactory?: Parameters<typeof makeHostPeRoutes>[2],
  hostWork?: HostWork,
  invocation?: PeInvocationFactory,
  resolveHostBaseUrl?: () => string,
  readRuntime?: DesktopReadRuntime,
) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      const server = Option.getOrUndefined(yield* Effect.serviceOption(HttpServer.HttpServer));
      const hostBaseUrl =
        resolveHostBaseUrl ??
        (() =>
          server
            ? `http://127.0.0.1:${server.address._tag === "UnixPathAddress" ? 0 : server.address.port}`
            : "http://127.0.0.1:0");
      const config = yield* DesktopHostConfig;
      const fleet = yield* RevitFleet;
      const revitRead = yield* RevitRead;
      const journal = yield* ActionJournal;
      const runs = yield* RunRegistry;
      const cache = yield* HeavyReadCache;
      const history = yield* CheckpointHistory;
      const readDoor = yield* ReadDoor;
      const factClock = yield* FactClock;
      const homes = yield* HomesService;
      const content = yield* ContentStore;
      const authorityDb = yield* AuthorityDb;
      const homeRead = yield* HomeRead;
      const workRead = yield* WorkRead;
      const workWrite = yield* WorkWrite;
      const workRoutes = yield* WorkRoutes;
      const update = yield* UpdateReader;
      const telemetry = yield* ReceiptExport;
      const homesServices = Context.make(HomesService, homes).pipe(
        Context.add(ContentStore, content),
        Context.add(AuthorityDb, authorityDb),
        Context.add(RunRegistry, runs),
      );

      const core = {
        config,
        fleet,
        revitRead,
        journal,
        runs,
        cache,
        history,
        readDoor,
        factClock,
        homes,
        homeRead,
        homesServices,
        workRead,
        workWrite,
        workRoutes,
      };
      const { routes, machineSpec, register, plugins, shell, inventoryInput } =
        yield* makeHostPeRoutes(
          hostBaseUrl,
          core,
          registrationsFactory,
          update,
          hostWork,
          telemetry,
          readRuntime,
        );
      // Scoped: the layer closes with this one, which stops its poll and unsets the host face.
      const machineContext = yield* Layer.build(
        MachineOwner.layer(machineSpec.sources, machineSpec.options),
      );
      const machine = Context.get(machineContext, MachineOwner);
      const releaseRegister = register.start();
      yield* Effect.addFinalizer(() => Effect.sync(releaseRegister));
      yield* bindShellInventory(fleet, shell, inventoryInput, (moves, commit) =>
        routes.workspace.applyDocumentLineage(moves, commit),
      );
      const stopShellMachine = machine.observe(() => {});
      yield* Effect.addFinalizer(() => Effect.sync(stopShellMachine));
      yield* Effect.addFinalizer(() => Effect.promise(() => plugins.close()));
      const handlers = {
        pe: peOwnerHandler(routes, invocation),
        plugins: plugins.fetch,
      };
      yield* addCapabilityIconRoutes(router, routes);
      yield* addPeHttpRoutes(router, handlers, history);
    }),
  ).pipe(Layer.provide(httpProblems));
