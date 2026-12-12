import { makeHostPeRoutes } from "./pe-services.ts";
import { Option } from "effect";
import { serviceFilePath } from "@pe/host-contracts/node/service-credentials";
import { HttpRouter, HttpServer } from "effect/http";
import { RevitBridge } from "@pe/host-internal/bridge";
import { CaptureStore } from "@pe/host-internal/sqlite";
import { UpdateReader } from "./update-reader.ts";
import { bindShellInventory } from "./session-inventory.ts";
import { MachineOwner, machineAcquisition, machineSessionAcquisition } from "./machine.ts";
import { bindControl } from "./control.ts";
import { RunRegistry } from "./run-registry.ts";
import { httpProblems } from "./http-problems.ts";
import {
  addCapabilityIconRoutes,
  addPeHttpRoutes,
  peOwnerHandler,
  type HostWork,
  type PeInvocationFactory,
} from "./pe-routes.ts";

import { createHash } from "node:crypto";
import type { StateDirectory } from "@pe/host-contracts/storage-types";
import type { ReceiptStamp } from "@pe/host-contracts/agent";
import { HostInputContext } from "./input-context.ts";
import {
  nativeCatalogIdentity,
  openRecordingReader,
  openRecordingWriter,
} from "./native-recording.ts";
import { type HostInputLane } from "@pe/host-internal/input-recording";
import { InvalidRead } from "@pe/host-internal/read-errors";

import { linkedCatalog } from "@pe/product-catalog/catalog";
import { execHostFile } from "@pe/host-internal/host-child";
import { resolve } from "node:path";
import { Context, Deferred, Effect, Layer, type Scope } from "effect";
import { ReceiptExport, admittedReceiptStamps, recordUpdateFact } from "./receipt-export.ts";
import type { ServiceFile } from "@pe/host-contracts/node/service-credentials";
import type { ServiceHostHandle } from "@pe/host-contracts/node/service-credentials";
import { openWindow, prepareHostBinding, resolveHostVersion } from "./host-lifecycle.ts";
import type { ClaimTelemetry } from "./claim-telemetry.ts";
import { makeHttpLive, resolveWebRoot } from "./app.ts";
import { hostCapabilities, hostOwnership, hostState } from "./host-ownership.ts";
import { installedTrayArguments, trayExecutable, startInstalledTray } from "./installed-tray.ts";
import { makeInstalledUpdateReader } from "./update-route.ts";
import { desktopRhvacRunnerLayer } from "./local/contributions.ts";
import { ActionJournalService, HostFactsService } from "./receipt-services.ts";
import { installedForeignAddins } from "./foreign-addins.ts";
import { readUpdateTimings } from "./update-timings.ts";

export type HostInputSelection =
  | { readonly kind: "live"; readonly capture: "automatic" | "off" }
  | {
      readonly kind: "recording";
      readonly directory: string;
      readonly at: string | null;
      readonly bindings?: ReadonlyMap<string, string>;
    };

/**
 * Single owner of the default live History capture mode.
 * Exception to ADR 0031 rule 5 (2026-12-09 root ruling): History capture ships dormant (off by
 * default) while the recording cap/WAL/CAS seam undergoes a cold-read redesign. Existing on-disk
 * History remains readable; pass `--capture-recording` to opt in to capture.
 */
export const defaultHostInputSelection: HostInputSelection = { kind: "live", capture: "off" };

/** Select the process input mode from the recording flags. */
export const recordingInputSelection = (
  argv: readonly string[],
): Effect.Effect<HostInputSelection, InvalidRead> => {
  const flags = argv.filter((arg) => arg.toLowerCase().startsWith("--recording"));
  const capture = argv.includes("--capture-recording");
  const noCapture = argv.includes("--no-capture-recording");
  if (!flags.length)
    return Effect.succeed({
      kind: "live",
      capture: capture && !noCapture ? "automatic" : defaultHostInputSelection.capture,
    });
  if (capture)
    return Effect.fail(
      new InvalidRead({
        message: "Use either --capture-recording or --recording <directory>",
        status: 400,
        problem: "recording.argument",
      }),
    );
  // Historical entry cannot inherit the live launcher's incumbent-eviction authority.
  if (argv.includes("--take-over-host"))
    return Effect.fail(
      new InvalidRead({
        message: "Recording cannot take over another host",
        status: 400,
        problem: "recording.argument",
      }),
    );
  const directory = argv[argv.indexOf("--recording") + 1];
  if (
    flags.length !== 1 ||
    flags[0] !== "--recording" ||
    !directory?.trim() ||
    directory.startsWith("-") ||
    directory.includes("\0")
  )
    return Effect.fail(
      new InvalidRead({
        message: "Use --recording <directory> exactly once",
        status: 400,
        problem: "recording.argument",
      }),
    );
  return Effect.try({
    try: (): HostInputSelection => ({ kind: "recording", directory: resolve(directory), at: null }),
    catch: () =>
      new InvalidRead({
        message: "Invalid --recording directory",
        status: 400,
        problem: "recording.argument",
      }),
  });
};

/** Identity comes from the already admitted artifact stamp, never current HEAD or a path. */
export const hostInputs = (stamp: ReceiptStamp | null, selection: HostInputSelection) =>
  Effect.gen(function* () {
    const bounds = { maxBytes: 256 * 1024 * 1024, maxTakings: 10_000 };
    const identityFor = (admitted: ReceiptStamp) => ({
      build: JSON.stringify({
        version: admitted.version,
        build: admitted.build,
        commit: admitted.commit,
      }),
      catalog: nativeCatalogIdentity(),
    });
    const historyStorageFor = (identity: { build: string; catalog: string }) =>
      hostState().directory(
        "recordings",
        createHash("sha256").update(identity.build).digest("hex"),
        identity.catalog,
        hostOwnership.serviceName,
        "history",
      );
    if (selection.kind === "live" && selection.capture === "off") {
      if (!stamp)
        return yield* HostInputContext.pipe(
          Effect.provide(HostInputContext.layer({ kind: "live" })),
        );
      const identity = identityFor(stamp);
      const storage = historyStorageFor(identity);
      // Dormant mode never creates or writes a History store, but keeps existing on-disk History readable.
      const lane = yield* openRecordingReader(storage.path, identity, bounds).pipe(
        Effect.map((historyReader): HostInputLane => ({ kind: "live", historyReader })),
        Effect.catch(() => Effect.succeed<HostInputLane>({ kind: "live" })),
      );
      return yield* HostInputContext.pipe(Effect.provide(HostInputContext.layer(lane)));
    }
    if (!stamp)
      return yield* new InvalidRead({
        message: "Recording requires an admitted host build",
        status: 409,
        problem: "recording.identity",
      });
    const identity = identityFor(stamp);
    if (selection.kind === "recording") {
      if (selection.at !== null)
        return yield* new InvalidRead({
          message: "Timeline recording points are not available yet",
          status: 409,
          problem: "recording.point",
        });
      const reader = yield* openRecordingReader(selection.directory, identity, bounds);
      return yield* HostInputContext.pipe(
        Effect.provide(
          HostInputContext.layer({
            kind: "recording",
            recordingStore: reader,
            at: null,
            bindings: selection.bindings && new Map(selection.bindings),
          }),
        ),
      );
    }
    const storage = historyStorageFor(identity);
    const directory = storage.path;
    // Recording is ancillary to live input. A store that cannot open must leave the host usable.
    const lane = yield* openRecordingWriter(storage, identity, bounds).pipe(
      Effect.map((writer): HostInputLane => ({ kind: "live", captureStore: writer })),
      Effect.catch((error) =>
        Effect.sync((): HostInputLane => {
          console.warn(
            `Recording is off for this build (${error.problem}) at ${directory}: ${error.message}`,
          );
          return {
            kind: "live",
            captureSetup: {
              at: 1,
              stoppedAt: Date.now(),
              reason: "setup",
              site: "builtin",
              op: "capture.setup",
            },
          };
        }),
      ),
    );
    return yield* HostInputContext.pipe(Effect.provide(HostInputContext.layer(lane)));
  });
/**
 * The journal is built in the program scope, and the launch scope (the bridge, the server) nests
 * inside it. The nesting is the order: the bridge releases first, so its last queue facts meet an
 * open journal, and the journal's Layer is the one closer. Tests build these two, not their own copy.
 */
export const openJournal = (stamp: ReceiptStamp | null, dir?: StateDirectory) =>
  Layer.build(
    ActionJournalService.live(stamp, dir).pipe(Layer.provideMerge(desktopRhvacRunnerLayer())),
  );
const launchOverJournal = <J, ROut, E, R>(
  journal: Context.Context<J>,
  launched: Layer.Layer<ROut, E, R>,
) => Layer.launch(launched).pipe(Effect.provideContext(journal));

/** Let the SDK handoff outlive the serving process, while the Tray records its resume route. */
export const hostUpdateLifecycle = Effect.fn("HostUpdates.lifecycle")(function* (
  telemetry: ReceiptExport["Service"],
  boundPort: () => number | null,
  shutdown: () => void,
) {
  const handoff = yield* Deferred.make<{ requestId: string; warningMs: number }>();
  let requestId: string | null = null;
  const serviceFile = serviceFilePath(hostOwnership.rootPath, hostOwnership.serviceName);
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
  // History capture ships dormant by default; `--capture-recording` opts in (see defaultHostInputSelection).
  inputSelection: HostInputSelection = defaultHostInputSelection,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      linkedCatalog();
      // One exporter for the launch: its scope unbinds the native producers and drains pending sends.
      const stamps = admittedReceiptStamps();
      const inputs = yield* hostInputs(stamps.host, inputSelection);
      const receipts = yield* openJournal(stamps.host);
      Context.get(receipts, ActionJournalService).bindInputContext(inputs);
      const telemetry = Context.get(
        yield* Layer.build(
          ReceiptExport.layer(stamps).pipe(Layer.provide(Layer.succeedContext(receipts))),
        ),
        ReceiptExport,
      );
      const open = process.argv.includes("--open");
      const showTray = process.argv.includes("--show-tray");
      if (showTray && hostOwnership.lane !== "installed")
        throw Error("Use tools/dev-tray.ps1 to show the checkout tray.");
      const reuse = async (incumbent: ServiceFile) => {
        console.log(
          `pe-host service '${hostOwnership.serviceName}' already serving on ${incumbent.port} (pid ${incumbent.pid})`,
        );
        if (open) await openWindow(incumbent.port);
        if (showTray)
          await execHostFile(trayExecutable(), installedTrayArguments(incumbent, true), {
            windowsHide: true,
            timeout: 10_000,
          });
      };
      // A historical launch never reuses or retires an incumbent with an unknown input graph.
      // It requests its own ephemeral listener; the existing service claim still refuses another owner.
      let boundPort: number | null = null;
      const latch = yield* Deferred.make<void>();
      const updates =
        inputs.lane.kind === "live" && hostOwnership.lane === "installed"
          ? yield* hostUpdateLifecycle(
              telemetry,
              () => boundPort,
              () => void Deferred.doneUnsafe(latch, Effect.void),
            )
          : undefined;
      const recovering = updates?.recovering;
      const binding =
        inputs.lane.kind === "live"
          ? yield* Effect.promise(() =>
              prepareHostBinding(
                open,
                resolveHostVersion(),
                undefined,
                undefined,
                recovering?.port,
              ),
            )
          : 0;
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
                    ...(inputs.lane.kind === "live" && hostOwnership.lane === "installed"
                      ? installedForeignAddins()
                      : {}),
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
      const webUrl =
        web && inputs.lane.kind === "live" ? yield* Deferred.make<string>() : undefined;
      const HttpLive = makeHttpLive({
        inputs,
        port,
        webUrl,
        capabilities: hostCapabilities,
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
            inputs.lane.kind === "live" && hostOwnership.lane === "installed"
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
          launchOverJournal(receipts, HttpLive).pipe(
            Effect.catchTag("ServeError", (error) => {
              const cause = error.cause;
              if (
                inputs.lane.kind !== "live" ||
                hostOwnership.lane !== "installed" ||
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

/** {@link makeHostPeRoutes} on the host's router. */
export const peRoutesLayer = (
  registrationsFactory?: Parameters<typeof makeHostPeRoutes>[2],
  hostWork?: HostWork,
  invocation?: PeInvocationFactory,
  resolveHostBaseUrl?: () => string,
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
      const bridge = Option.getOrUndefined(yield* Effect.serviceOption(RevitBridge));
      const update = yield* UpdateReader;
      const captures = Option.getOrUndefined(yield* Effect.serviceOption(CaptureStore));
      const telemetry = yield* ReceiptExport;
      const runs = yield* RunRegistry;
      const inputs = Option.getOrUndefined(yield* Effect.serviceOption(HostInputContext));
      const { routes, machineSpec, register, plugins, shell, inventoryInput } =
        yield* makeHostPeRoutes(
          hostBaseUrl,
          bridge,
          registrationsFactory,
          update,
          hostWork,
          captures,
          telemetry,
        );
      // Scoped: the layer closes with this one, which stops its poll and unsets the host face.
      const machineContext = yield* Layer.build(
        MachineOwner.layer(machineSpec.sources, machineSpec.options),
      );
      const machine = Context.get(machineContext, MachineOwner);
      const releaseRegister = register.start();
      yield* Effect.addFinalizer(() => Effect.sync(releaseRegister));
      if (bridge) {
        const unbindDispatch = bridge.bindShellDispatch?.({
          capture: shell.captureDispatch,
          refusal: (fence) => shell.dispatch(fence, () => undefined),
        });
        if (unbindDispatch) yield* Effect.addFinalizer(() => Effect.sync(unbindDispatch));
        const log = yield* HostFactsService;
        yield* bindShellInventory(
          bridge,
          shell,
          inventoryInput,
          (moves, commit) => routes.workspace.applyDocumentLineage(moves, commit),
          log,
        );
      } else
        yield* Effect.promise(() =>
          shell.ingest({ documents: [], sessions: { sessions: [] }, lineage: [] }),
        );
      const stopShellMachine = machine.observe(() => {});
      bindControl({
        runs,
        acquired: machineAcquisition,
        acquiredSession: machineSessionAcquisition,
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          stopShellMachine();
          bindControl({
            runs: undefined,
            acquired: () => null,
            acquiredSession: () => null,
          });
        }),
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => plugins.close()));
      const handlers = {
        pe: peOwnerHandler(routes, invocation),
        plugins: plugins.fetch,
      };
      if (!inputs || inputs.lane.kind === "live") yield* addCapabilityIconRoutes(router, routes);
      yield* addPeHttpRoutes(router, handlers, inputs);
    }),
  ).pipe(Layer.provide(httpProblems));
