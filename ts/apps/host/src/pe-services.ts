import type { AdmittedRoutes, Receipt } from "@pe/host-contracts/agent";
import {
  WORK_TIMELINE_READ,
  actionAdmissionSchema,
  feedDep,
  type FeedDep,
  discoveryMachine,
  readingKey,
} from "@pe/host-contracts/agent";
import {
  ActionJournal,
  CheckpointHistory,
  HeavyReadCache,
  HomeRead,
  HomesService,
  ReadDoor,
  RevitFleet,
  RevitRead,
  RunRegistry,
  WorkRead,
  WorkWrite,
  writer,
} from "@pe/host-core";
import { peDbRouteDocumentStore, sharedPeDb } from "@pe/host-internal/sqlite";
import { homeLogLines } from "@pe/host-contracts/node/product-paths";
import { stateScope } from "@pe/host-contracts/node/service-identity";
import { settleOnce } from "@pe/runtime/obligation";
import type { ShellBasis } from "../../../packages/host-contracts/src/agent/shell-state.ts";
import {
  acquireContentRoots,
  contentHomes,
  contentHomesFound,
  observeContentRoots,
} from "./content-roots.ts";
import { openHostCatalog } from "./host-catalog.ts";
import { openShellState } from "./places.ts";

import { outwardSendsKind, readOutwardSends } from "@pe/host-contracts/node/outward-sends";
import type { ThreadPresence } from "@pe/host-contracts/pe-api";
import { createRouteRegistrations } from "@pe/product-catalog/node/routes";
import { Effect, FiberSet, Stream } from "effect";
import { unwatchFile, watchFile } from "node:fs";
import { PictureCaptureStore } from "./captures-route.ts";
import { createContributionContent } from "./content-catalog.ts";
import { desktopPeDbPath, type DesktopHostConfigValue } from "./desktop-config.ts";
import { HostDocumentMarks } from "./document-marks.ts";
import { runPods } from "./family-actions.ts";
import { HostInputContext } from "./input-context.ts";
import { importShippedPods } from "./installed-pods.ts";
import { hostMachineFace, machineSources, type MachineOptions } from "./machine.ts";
import { readWorkCensus, type NavigationSources } from "./navigation.ts";
import { resolvePodActScript } from "./operation-script.ts";
import { bindPackageLifecycle } from "./package-lifecycle.ts";
import { bindPackageScanLogger, packageScanLog } from "./packages.ts";
import { productPagesRoots } from "./page-libraries.ts";
import { createPeRoutes, type HostWork } from "./pe-routes.ts";
import { createPluginsHandler } from "./plugins-handler.ts";
import { stopPackageDiscovery } from "./pod-capture.ts";
import { type ReceiptExporter } from "./receipt-export.ts";
import { openHostFacts, publishFeedSources } from "./feed.ts";
import { hostResourceObserver, markReadings, resourceSnapshot } from "./resource-adapters.ts";
import { buildRuns, type NoticeSources } from "./runs.ts";
import { openThreadPointers } from "./thread-pointers.ts";
import { homeWriteTimelineSource, onSettingWritten } from "./tiered-settings.ts";
import { registerTimelineSource } from "./reads/work-timeline.ts";
import { UpdateReader } from "./update-reader.ts";
import { makeInstalledUpdateReader } from "./update-route.ts";

/** The exporter a route needs but its composition did not provide; reading it is a wiring fault. */
const missingTelemetry = (): ReceiptExporter => {
  throw Error("Receipt export is unavailable: provide ReceiptExport.");
};
/** The `@pe/host-core` services the `/pe/*` surface is built over (no bridge, no ambient state). */
export interface HostPeCore {
  readonly config: DesktopHostConfigValue;
  readonly fleet: RevitFleet["Service"];
  readonly revitRead: RevitRead["Service"];
  readonly journal: ActionJournal["Service"];
  readonly runs: RunRegistry["Service"];
  readonly cache: HeavyReadCache["Service"];
  readonly history: CheckpointHistory["Service"];
  readonly readDoor: ReadDoor["Service"];
  readonly homes: HomesService["Service"];
  readonly homeRead: HomeRead["Service"];
  readonly workRead: WorkRead["Service"];
  readonly workWrite: WorkWrite["Service"];
}

function* hostPeRoutes(
  hostBaseUrl: string | (() => string),
  core: HostPeCore,
  registrationsFactory: typeof createRouteRegistrations = createRouteRegistrations,
  update: UpdateReader["Service"] = makeInstalledUpdateReader(),
  hostWork?: HostWork,
  telemetry: ReceiptExporter = missingTelemetry(),
) {
  const { config, fleet, journal } = core;
  const hostState = config.stateTree;
  const resolveHostBaseUrl = () =>
    typeof hostBaseUrl === "function" ? hostBaseUrl() : hostBaseUrl;
  const runtime = yield* Effect.context<never>();
  // Promise-shaped route callbacks share the route scope, including in-flight bridge reads.
  const callbacks = yield* FiberSet.make();
  const forkCallback = yield* FiberSet.runtime(callbacks)();
  const runRouteEffect = yield* FiberSet.runtimePromise(callbacks)();
  const log = (entry: Effect.Effect<void>) => {
    forkCallback(entry);
  };
  const flushPackageScanLog = bindPackageScanLogger(
    (message) => log(Effect.logInfo(message)),
    packageScanLog.in(hostState().directory("host", config.serviceName, "log")),
  );
  yield* Effect.addFinalizer(() => Effect.promise(flushPackageScanLog));
  // The core journal commits `host_fact` rows; this tail is how they reach the Register (P-049).
  const facts = yield* openHostFacts();
  // Fleet changes, fanned out to the route callbacks that follow the open documents.
  const fleetListeners = new Set<() => void>();
  yield* Effect.forkScoped(
    Stream.runForEach(fleet.events, () =>
      Effect.sync(() => fleetListeners.forEach((listener) => listener())),
    ),
  );
  /** A fact whose key is the canonical dep it moves. */
  const canonical = (dep: FeedDep) => facts.append({ kind: "reading", key: dep, dep });
  const marks = yield* HostDocumentMarks;
  const pictures = yield* PictureCaptureStore;
  const inputContext = yield* Effect.serviceOption(HostInputContext);
  // Unbound is a working state (ADR 0037 rule 2): the host starts, and the feed says where it looked.
  const rootsOwner = acquireContentRoots();
  yield* Effect.addFinalizer(() => Effect.sync(rootsOwner.close));
  for (const line of homeLogLines(contentHomesFound())) yield* Effect.logInfo(line);
  let contributionChanged = () => {};
  let contributionPublication = Promise.resolve();
  const content = createContributionContent({
    worldRoot: stateScope(hostState(), hostState().agent),
    homeRoot: () => contentHomes().find((home) => home.tier === "user")?.root,
    pagesRoots: productPagesRoots,
    changed: () => contributionChanged(),
    bootstrap: async (signal) => {
      if (!contentHomes().some((home) => home.tier === "user")) return;
      const imported = await importShippedPods({ captures: pictures, signal });
      const refused = imported.outcomes.filter((outcome) => outcome.outcome === "refused");
      if (refused.length)
        throw Error(
          `Shipped Pod import refused: ${refused.map((outcome) => outcome.reason).join("; ")}`,
        );
    },
  });
  bindPackageLifecycle(content.lifecycle);
  // The workspace's admissions are built before the HTTP mount. Static routes use their contracts.
  const admittedRoutes: AdmittedRoutes = () => hostWork?.workspace.admittedRoutes() ?? [];
  // Thread lifecycle and canonical thread IDs are owned externally by T3 (`t3.db`), so Pe does not
  // maintain a shadow thread registry here; validate only a bounded, safe non-empty thread ID.
  const pointers = openThreadPointers(
    hostState(),
    (id) =>
      id.length > 0 &&
      id.length <= 256 &&
      !/[\0\r\n/\\]/.test(id) &&
      id !== "__proto__" &&
      id !== "constructor" &&
      id !== "prototype",
  );
  hostWork?.pointers?.bind(pointers);
  const navigationSources: NavigationSources = {
    contexts: () => [],
    subscribe: (notify) => {
      fleetListeners.add(notify);
      return () => void fleetListeners.delete(notify);
    },
    // The fleet roster names every open lifetime. It carries no address or project home: a
    // `project:<id>` file home does not resolve from here until `HomeRead` answers it (K1).
    documents: async () =>
      (await runRouteEffect(fleet.roster)).documents.map((document) => ({
        key: document.act.key,
        session: document.sessionId,
        fence: document.act.fence,
        address: null,
        projectHome: null,
      })),
  };
  const shell = openShellState(hostState(), admittedRoutes, true);
  const inventoryInput: { current?: object; committed?: object } = {};
  type Census = {
    inputs: { Inventory: ShellBasis };
    roster: object | undefined;
    value: NonNullable<NoticeSources["machine"]>;
  };
  let committedMachine: Census | undefined;
  /** A finished census awaiting the commit that lands its frame with its rows. */
  let pendingMachine: Census | undefined;
  // A census still describes the shell when nothing it read moved since.
  const holds = (census: Census) =>
    shell.matches(census.inputs) && census.roster === inventoryInput.current;
  const censusInputs = () => {
    const current = shell.read();
    return { Inventory: current.Inventory.basis };
  };
  const receipts = new Map<string, NoticeSources["receipts"][number]>();
  let works:
    | {
        inputs: { Inventory: ShellBasis };
        value: Awaited<ReturnType<typeof readWorkCensus>> & { observedAt: string };
      }
    | undefined;
  const beats = new Map<string, ThreadPresence & { at: number }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let following = false;

  function commitRegister() {
    const now = Date.now();
    for (const [caller, beat] of beats) if (now - beat.at >= 10_000) beats.delete(caller);
    const census = pendingMachine && holds(pendingMachine) ? pendingMachine : undefined;
    pendingMachine = undefined;
    const work = works && shell.matches(works.inputs) ? works.value : undefined;
    const rows = buildRuns(
      {
        receipts: [...receipts.values()],
        works: work?.works ?? [],
        machine:
          census?.value ??
          (committedMachine &&
          holds(committedMachine) &&
          shell.read().Machine.outcome.kind === "success"
            ? committedMachine.value
            : null),
        outwardSends: readOutwardSends(hostState()),
      },
      now,
    );
    shell.project({
      rows,
      delivery: {
        tray: [...beats.values()].some((beat) => beat.thread === null),
        looking: [...new Set([...beats.values()].flatMap((beat) => beat.thread ?? []))].sort(),
      },
      Work: work
        ? { kind: "success", value: work }
        : { kind: "failure", error: "Work census is awaiting current sources" },
      Machine: census && { kind: "success", value: discoveryMachine(census.value) },
    });
    if (census) committedMachine = census;
  }

  let registerFailing = false;
  function changed() {
    if (!following) return;
    timer ??= setTimeout(() => {
      timer = undefined;
      // A Register that cannot commit this time keeps what it shows and tries again on the next
      // change; it never takes the host down.
      try {
        commitRegister();
        registerFailing = false;
      } catch (error) {
        if (!registerFailing) console.warn("Register: could not commit", error);
        registerFailing = true;
      }
    }, 50);
  }

  const register = {
    start() {
      following = true;
      const receipt = (r: Receipt) => {
        if (!following || r.body.kind !== "action") return;
        const previous = receipts.get(r.body.value.id);
        if (previous && previous.revision >= r.revision) return;
        receipts.set(r.body.value.id, { revision: r.revision, action: r.body.value });
        changed();
      };
      let work:
        | ReturnType<typeof settleOnce<Awaited<ReturnType<typeof readWorkCensus>>>>
        | undefined;
      let workDirty = false;
      const readWorks = () => {
        if (work) {
          workDirty = true;
          return;
        }
        const inputs = { Inventory: shell.read().Inventory.basis };
        const roster = inventoryInput.committed;
        const request = settleOnce(() => readWorkCensus(routes.workspace), 30_000);
        work = request;
        void request.result.then((result) => {
          if (work !== request) return;
          work = undefined;
          if (roster !== inventoryInput.current) {
            workDirty = false;
            return;
          }
          if (workDirty || !shell.matches(inputs)) {
            workDirty = false;
            return readWorks();
          }
          works =
            result.kind === "resolve"
              ? { inputs, value: { ...result.value, observedAt: new Date().toISOString() } }
              : undefined;
          changed();
        });
      };
      const releases = [
        observeContentRoots(changed),
        facts.subscribe(({ event }) => {
          if (event.kind === "receipt") receipt(event.receipt);
        }),
        routes.workspace.subscribeUncaptured(readWorks),
        // Keep the Machine owner observing its inputs even when no surface is mounted.
        hostMachineFace.observe(() => {}),
        shell.subscribe(({ frames }) => {
          if (frames.some(({ domain }) => domain === "Inventory")) readWorks();
        }),
        () => unwatchFile(outwardSendsKind.in(hostState()).path, changed),
      ];
      watchFile(outwardSendsKind.in(hostState()).path, { interval: 2_000 }, changed);
      for (const { event } of facts.read(0, ({ event }) => event.kind === "receipt").entries)
        if (event.kind === "receipt") receipt(event.receipt);
      changed();
      return () => {
        following = false;
        clearTimeout(timer);
        timer = undefined;
        work?.retire();
        work = undefined;
        releases.forEach((release) => release());
        receipts.clear();
        beats.clear();
      };
    },
    beat(caller: string, value: ThreadPresence) {
      const now = Date.now();
      const previous = beats.get(caller);
      const hadExpired = [...beats.values()].some((beat) => now - beat.at >= 10_000);
      const present = value.thread === null ? value.visible : value.visible && value.focused;
      if (present) {
        beats.delete(caller);
        beats.set(caller, { ...value, at: now });
        const oldest = beats.keys().next().value;
        if (beats.size > 200 && oldest !== undefined) beats.delete(oldest);
      } else beats.delete(caller);
      if (
        hadExpired ||
        Boolean(previous) !== present ||
        (present && previous?.thread !== value.thread)
      )
        changed();
    },
  };
  // The owner itself is built by the caller's scope (`MachineOwner.layer`); routes reach it late-bound.
  const machineSpec = {
    // TODO(K1): `machineSources` still reads the retired journal's `list()` and a bridge; it is
    // handed the core journal and no bridge until the Machine owner's slice cuts over.
    sources: machineSources(journal, undefined, update),
    options: {
      yearsState: hostState().directory("host", config.serviceName),
      shellPublication: () => {
        const inputs = censusInputs();
        const roster = inventoryInput.committed;
        return (value) => {
          if (!shell.matches(inputs) || roster !== inventoryInput.current) return;
          // The Register publisher commits Machine and its rows together.
          pendingMachine = { inputs: { Inventory: inputs.Inventory }, roster, value };
          changed();
        };
      },
      fault: (fault) =>
        telemetry.track(
          telemetry.record({
            kind: "diagnostic",
            code: fault.kind === "deadline" ? "reading.timeout" : "reading.failed",
            readingKind: "machine",
            readingLeg: fault.leg,
            elapsedMs: fault.elapsedMs,
          }),
        ),
      automaticUpdates: config.lane === "installed" ? { peaActive: () => false } : undefined,
    } satisfies MachineOptions,
  };
  const { catalog, registrations, scopedPointer, scopedPages } = yield* openHostCatalog({
    get hostBaseUrl() {
      return resolveHostBaseUrl();
    },
    bridge: undefined,
    content,
    hostWork,
    registrationsFactory,
    runRouteEffect,
  });
  contributionChanged = () => {
    contributionPublication = catalog.changed({ kind: "content" });
    // The Pods home's members are what `local:pod.*` leaves read: their change is its fact.
    canonical(feedDep.home("pods"));
  };
  // No bridge and no retained readings: the resource adapters' native legs await D4 (K1 glue).
  const hostObserve = hostResourceObserver(
    undefined,
    undefined,
    undefined,
    resolveHostBaseUrl,
    undefined,
    hostMachineFace,
    undefined,
    catalog.observe,
  );
  const routes = createPeRoutes({
    shell,
    inputs: inputContext._tag === "Some" ? inputContext.value : undefined,
    workspace: hostWork?.workspace,
    registrations,
    ...(hostWork
      ? {}
      : { store: peDbRouteDocumentStore(() => sharedPeDb(desktopPeDbPath(config))) }),
    stateRoot: config.rootPath,
    seq: () => facts.last,
    // No `turnElementNames`: it read the retired journal and dispatched on the bridge; the route
    // answers unavailable until it reads through `RevitRead` under the request's identity (K1).
    navigation: navigationSources,
    capabilityCatalog: catalog,
    podIconPackages: async (scope) => content.scopedPackages(await scopedPointer(scope)),
    revitCommandIcon: catalog.revitCommandIcon,
    capabilityAct: {
      get hostBaseUrl() {
        return resolveHostBaseUrl();
      },
      pages: async (scope) => {
        const pointer = scope.documentKey ? await scopedPointer(scope) : null;
        return pointer === undefined ? [] : (await scopedPages(scope, pointer, true)).rows;
      },
      postRevit: (id, target, commandId, identity) =>
        runRouteEffect(
          Effect.gen(function* () {
            // The press's own Writer: a read-only identity or a stopped Pea run posts nothing.
            const by = yield* writer(identity).pipe(Effect.provideService(RunRegistry, core.runs));
            const row = yield* journal.admit(
              actionAdmissionSchema.parse({
                id,
                key: "revit.apply.command.execute",
                target,
                input: { commandId },
              }),
              by,
            );
            return row.state === "running" ? yield* journal.wait(id) : row;
          }),
        ),
      // A Do script resolves from the user and firm Pods homes; a document's project home is not
      // read here until `HomeRead` answers it (K1).
      script: async (key, _scope, page) => resolvePodActScript(key, page, undefined),
    },
    // Bytes, not a list: a member read waits for any rebuild a change signal started.
    contributionRead: async (key, hash) => {
      await content.settled();
      return content.member(key, hash);
    },
    observeHostResource: (request, publish, after) =>
      (request.kind === "thread-pointers"
        ? pointers.observe(request.thread, (value) =>
            publish(resourceSnapshot(readingKey(request), value)),
          )
        : undefined) ?? hostObserve(request, publish, after),
    markReadings: markReadings(marks, (ref, key, at) =>
      ref
        ? runPods({}, Effect.provide(marks.readFrame(ref, key, at), runtime))
        : Promise.resolve(null),
    ),
    telemetry,
    navigationLog: (receipt, join) =>
      log(Effect.logInfo("Place navigation", { ...receipt, ...join })),
    noticesPresence: (caller, presence) => register.beat(caller, presence),
  });
  const stopFeedSources = publishFeedSources(facts, {
    workspace: routes.workspace,
    marks,
  });
  const stopShellFeed = shell.subscribe((transfer) => {
    const domains = new Set(transfer.frames.map((frame) => frame.domain));
    if (domains.has("Machine")) canonical(feedDep.machine);
    if (domains.has("Inventory")) canonical(feedDep.inventory);
    // Every transfer moves `shell`, a Work one too: a thread's Works (`thread-work`) hold no Work
    // dep of their own, so the Work fact alone would never reach them.
    canonical(feedDep.shell);
  });
  const stopSettingsFeed = onSettingWritten(({ tier, owner }) => {
    facts.append({ kind: "reading", key: "settings.machine", dep: feedDep.settings(tier, owner) });
    // A home write is a Timeline step: `shell` moves every Timeline that holds it.
    facts.append({ kind: "reading", key: WORK_TIMELINE_READ, dep: feedDep.shell });
  });
  // Home writes are a Timeline source of this host, registered here and released with it.
  const stopHomeWriteTimeline = registerTimelineSource(homeWriteTimelineSource);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      stopFeedSources();
      stopShellFeed();
      stopSettingsFeed();
      stopHomeWriteTimeline();
    }),
  );
  const plugins = {
    close: async () => {
      await content.close();
      stopPackageDiscovery();
      bindPackageLifecycle(undefined);
    },
    fetch: createPluginsHandler(content, () => contributionPublication),
  };
  return {
    routes,
    catalog,
    machineSpec,
    register,
    plugins,
    shell,
    inventoryInput,
  };
}

/**
 * The host-owned `/pe/*` surface, built in the launch scope over Pe-owned metadata.
 */
export const makeHostPeRoutes = Effect.fn("peRoutes.make")(hostPeRoutes);
