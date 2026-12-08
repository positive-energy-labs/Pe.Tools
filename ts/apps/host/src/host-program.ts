import { makeHostPeRoutes } from "./pe-services.ts";
import { AgentSettingsDoor, makeAgentSettingsDoor } from "./engine/agent-settings.ts";
import { EngineUnavailable, startHostEngine } from "./engine/background.ts";
import { Option } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { RevitBridge } from "@pe/host-internal/bridge";
import { CaptureStore } from "./observation-store.ts";
import { UpdateReader } from "./update-reader.ts";
import { bindShellInventory } from "./session-inventory.ts";
import {
  MachineOwner,
  machineAcquisition,
  machineSessionAcquisition,
  type MachineShareAdapter,
} from "./machine.ts";
import { bindControl } from "./control.ts";
import { addBrowserHandback } from "./chat-browser-route.ts";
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
import { type StateDirectory } from "@pe/host-contracts/kinds";
import type { ReceiptStamp } from "@pe/agent-contracts";
import { HostInputContext } from "./input-context.ts";
import {
  nativeCatalogIdentity,
  openRecordingReader,
  openRecordingWriter,
} from "./native-recording.ts";
import { type HostInputLane } from "@pe/host-internal/input-recording";
import { InvalidRead } from "@pe/host-internal/read-errors";

import { linkedCatalog } from "@pe/mcps/product-catalog";
import { execHostFile, spawnHostChild } from "@pe/host-internal/host-child";
import { dirname, join, resolve } from "node:path";
import { Context, Deferred, Effect, Layer, type Scope } from "effect";
import { ReceiptExport, admittedReceiptStamps, recordUpdateFact } from "./receipt-export.ts";
import { serviceFilePath, type ServiceFile } from "@pe/host-contracts/pe-service";
import type { ServiceHostHandle } from "@pe/host-contracts/pe-service-host";
import { openWindow, prepareHostBinding, resolveHostVersion } from "./host-lifecycle.ts";
import { makeHttpLive, resolveWebRoot } from "./app.ts";
import { hostCapabilities, hostOwnership, hostState } from "./host-ownership.ts";
import { trayOwnerArguments } from "@pe/host-contracts/service-identity";
import { makeInstalledUpdateReader } from "./update-route.ts";
import { ActionJournalService, HostLogService } from "./receipt-services.ts";
import { installedForeignAddins } from "./foreign-addins.ts";

export type HostInputSelection =
  | { readonly kind: "live"; readonly capture: "automatic" | "off" }
  | {
      readonly kind: "recording";
      readonly directory: string;
      readonly at: string | null;
      readonly bindings?: ReadonlyMap<string, string>;
    };

/** Select the process input mode from the recording flags. */
export const recordingInputSelection = (
  argv: readonly string[],
): Effect.Effect<HostInputSelection, InvalidRead> => {
  const flags = argv.filter((arg) => arg.toLowerCase().startsWith("--recording"));
  const capture = argv.includes("--capture-recording");
  if (!flags.length)
    return Effect.succeed({ kind: "live", capture: capture ? "automatic" : "off" });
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
    if (selection.kind === "live" && selection.capture === "off")
      return yield* HostInputContext.pipe(Effect.provide(HostInputContext.layer({ kind: "live" })));
    if (!stamp)
      return yield* new InvalidRead({
        message: "Recording requires an admitted host build",
        status: 409,
        problem: "recording.identity",
      });
    const identity = {
      build: JSON.stringify({ version: stamp.version, build: stamp.build, commit: stamp.commit }),
      catalog: nativeCatalogIdentity(),
    };
    const bounds = { maxBytes: 256 * 1024 * 1024, maxTakings: 10_000 };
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
    const storage = hostState().directory(
      "recordings",
      createHash("sha256").update(identity.build).digest("hex"),
      identity.catalog,
      hostOwnership.serviceName,
      "history",
    );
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
  Layer.build(ActionJournalService.live(stamp, dir));
export const launchOverJournal = <J, ROut, E, R>(
  journal: Context.Context<J>,
  launched: Layer.Layer<ROut, E, R>,
) => Layer.launch(launched).pipe(Effect.provideContext(journal));

/** The shared host lifecycle used by both installed startup and source web development. */
export const hostProgram = (
  web?: (
    handle: ServiceHostHandle,
    ready: Deferred.Deferred<string>,
  ) => Effect.Effect<never, Error, Scope.Scope>,
  onShutdown?: () => void,
  // Exception to ADR 0031 rule 5: in field 0.7.40, ADR 0065's takingsLock, full loadBundle()
  // and fsyncSync stalled live HTTP reads with O(N²) work, and build-pinned buckets orphaned History
  // after updates. --capture-recording and --recording <dir> keep capture and replay available
  // until History moves off the read path onto local SQLite WAL (ADR 0066).
  inputSelection: HostInputSelection = { kind: "live", capture: "off" },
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
          await execHostFile(installedTrayExecutable(), installedTrayArguments(incumbent, true), {
            windowsHide: true,
            timeout: 10_000,
          });
      };
      // A historical launch never reuses or retires an incumbent with an unknown input graph.
      // It requests its own ephemeral listener; the existing service claim still refuses another owner.
      let boundPort: number | null = null;
      let updateShutdownId: string | null = null;
      const handoff = yield* Deferred.make<{ requestId: string; warningMs: number }>();
      const updateReader =
        inputs.lane.kind === "live"
          ? makeInstalledUpdateReader(
              (fact) => recordUpdateFact(telemetry, fact),
              (requestId, warningMs) =>
                void Deferred.doneUnsafe(handoff, Effect.succeed({ requestId, warningMs })),
              () => boundPort,
            )
          : undefined;
      const recovering = updateReader?.resumeHandoff();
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

      const latch = yield* Deferred.make<void>();
      const handle = yield* Deferred.make<ServiceHostHandle>();
      yield* Effect.forkScoped(
        Deferred.await(handle).pipe(
          Effect.andThen(
            Effect.tryPromise({
              try: () =>
                telemetry.record({
                  kind: "usage",
                  event: "app_boot",
                  counters:
                    inputs.lane.kind === "live" && hostOwnership.lane === "installed"
                      ? installedForeignAddins()
                      : {},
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
      // The update reader's handoff is a Promise-world callback: it only settles this signal, and
      // the fiber below sleeps and settles the latch, so the exit is owned by the launch scope.
      yield* Effect.forkScoped(
        Deferred.await(handoff).pipe(
          Effect.flatMap(({ requestId, warningMs }) =>
            Effect.sleep(500 + warningMs).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  updateShutdownId = requestId;
                  updateReader?.stopping();
                }),
              ),
              Effect.andThen(Effect.sleep(500)),
              Effect.andThen(Deferred.succeed(latch, undefined)),
            ),
          ),
        ),
      );
      const HttpLive = makeHttpLive({
        inputs,
        port,
        webUrl,
        capabilities: hostCapabilities,
        lifecycle: {
          latch,
          handle,
          onBound: (port) => {
            boundPort = port;
          },
          startTray:
            inputs.lane.kind === "live" && hostOwnership.lane === "installed"
              ? (handle) =>
                  startInstalledTray(
                    handle,
                    showTray,
                    recovering?.requestId,
                    () => updateShutdownId,
                  )
              : undefined,
        },
        updateReader,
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

const installedTrayExecutable = () =>
  join(dirname(hostOwnership.executablePath), "tray", "Pe.Host.Tray.exe");

function installedTrayArguments(
  file: ServiceFile,
  show: boolean,
  recoveryRequestId?: string,
): string[] {
  return [
    ...trayOwnerArguments(hostOwnership),
    "--parent-pid",
    String(file.pid),
    "--parent-start",
    file.processStartUtc,
    "--service-file",
    serviceFilePath(hostOwnership.rootPath, hostOwnership.serviceName),
    ...(recoveryRequestId ? ["--recover-update", recoveryRequestId] : []),
    ...(show ? ["--show"] : []),
  ];
}

/** Claim-owned child: EOF asks the shim to dispose, and the finalizer awaits its actual exit. */
async function startInstalledTray(
  handle: ServiceHostHandle,
  show = false,
  recoveryRequestId?: string,
  shutdownRequestId: () => string | null = () => null,
): Promise<() => Promise<void>> {
  let stopping = false;
  let retries = 0;
  let recovery: ReturnType<typeof setTimeout> | undefined;
  let current: { child: ReturnType<typeof spawnHostChild>; exited: Promise<void> };
  const recover = () => {
    if (stopping || recovery) return;
    if (retries >= 3) {
      console.warn("pe-host tray recovery exhausted; tray unavailable until the host restarts");
      return;
    }
    recovery = setTimeout(
      () => {
        recovery = undefined;
        if (!stopping)
          void launch().catch((error) => {
            console.warn(`pe-host tray recovery: ${String(error)}`);
            recover();
          });
      },
      1_000 * 2 ** retries++,
    );
  };
  const launch = async () => {
    const child = spawnHostChild(
      "Tray",
      installedTrayExecutable(),
      installedTrayArguments(handle.serviceFile, show, recoveryRequestId),
      { windowsHide: true, stdio: ["pipe", "ignore", "ignore"] },
    );
    const exited = new Promise<void>((resolve) => {
      child.once("close", (code, signal) => {
        if (code !== 0) console.warn(`pe-host tray exited: ${code ?? signal}`);
        resolve();
        recover();
      });
    });
    current = { child, exited };
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
      child.once("close", () => reject(Error("Tray exited before startup")));
    });
  };
  try {
    await launch();
  } catch (error) {
    stopping = true;
    if (recovery) clearTimeout(recovery);
    throw error;
  }
  return async () => {
    stopping = true;
    if (recovery) clearTimeout(recovery);
    const { child, exited } = current;
    const requestId = shutdownRequestId();
    child.stdin?.end(requestId ? `update ${requestId}\n` : undefined);
    // A shim that does not dispose on EOF must not hold the host: the installer stub gives a
    // handed-off host 120 s to exit, and a successor's claim waits on this pid. Bounded, then killed.
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const timer = new Promise<"timeout">((resolve) => {
      timeout = setTimeout(() => resolve("timeout"), 5_000);
    });
    const outcome = await Promise.race([exited, timer]);
    clearTimeout(timeout);
    if (outcome === "timeout") {
      console.warn("pe-host tray did not exit on EOF within 5 s; killing it");
      child.kill();
      await exited;
    }
  };
}

/** {@link makeHostPeRoutes} on the host's router. The sidecar stops when the launch scope closes. */
export const peRoutesLayer = (
  registrationsFactory?: Parameters<typeof makeHostPeRoutes>[2],
  share?: MachineShareAdapter,
  hostWork?: HostWork,
  invocation?: PeInvocationFactory,
) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      const { address } = yield* HttpServer.HttpServer;
      const hostBaseUrl = `http://127.0.0.1:${address._tag === "UnixPathAddress" ? 0 : address.port}`;
      const bridge = Option.getOrUndefined(yield* Effect.serviceOption(RevitBridge));
      const update = yield* UpdateReader;
      const captures = Option.getOrUndefined(yield* Effect.serviceOption(CaptureStore));
      const telemetry = yield* ReceiptExport;
      const runs = yield* RunRegistry;
      const inputs = Option.getOrUndefined(yield* Effect.serviceOption(HostInputContext));
      // A recording reads its own inputs and never connects to the machine's session store.
      const starting =
        inputs && inputs.lane.kind !== "live" ? undefined : yield* startHostEngine(hostBaseUrl);
      const engine = starting?.engine;
      const mount = makeHostPeRoutes(
        hostBaseUrl,
        bridge,
        registrationsFactory,
        update,
        share,
        hostWork,
        captures,
        telemetry,
        engine,
      );
      const {
        threadHistory,
        send,
        threadRoutes,
        routes,
        machineSpec,
        register,
        plugins,
        shell,
        inventoryInput,
      } = yield* starting
        ? mount.pipe(
            Effect.provideService(
              AgentSettingsDoor,
              yield* makeAgentSettingsDoor(
                {
                  getSettings: () => starting.settings()?.getSettings() ?? new EngineUnavailable(),
                  updateSettings: (input) =>
                    starting.settings()?.updateSettings(input) ?? new EngineUnavailable(),
                },
                starting.providers,
                starting.status,
              ),
            ),
          )
        : mount;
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
        const log = yield* HostLogService;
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
        history: threadHistory,
        threads: threadRoutes,
        pe: peOwnerHandler(routes, invocation),
        plugins: plugins.fetch,
      };
      if (!inputs || inputs.lane.kind === "live") yield* addCapabilityIconRoutes(router, routes);
      const readyEngine = engine && {
        ...engine,
        handle: {
          ...engine.handle,
          send: (input: Parameters<typeof engine.handle.send>[0]) =>
            update.handoffPending() || update.automaticPending()
              ? Effect.succeed({
                  ok: false,
                  refusal: "unavailable",
                  detail: update.handoffPending()
                    ? "Pe.Tools is about to close for the update. Wait until it restarts to send a message."
                    : "An automatic update is starting.",
                } as const)
              : send(engine, input),
        },
      };
      yield* addBrowserHandback(router, readyEngine?.handle.send);
      yield* addPeHttpRoutes(router, handlers, inputs, routes.agentSettings, readyEngine);
    }),
  ).pipe(Layer.provide(httpProblems));
