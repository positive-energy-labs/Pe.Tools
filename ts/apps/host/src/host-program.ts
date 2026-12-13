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
