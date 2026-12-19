import {
  discoveryMachine,
  feedDep,
  sdkReadingSchema,
  shellTimelineArgsSchema,
  type AdmittedRoutes,
  type FeedDep,
} from "@pe/host-contracts/agent";
import { outwardSendsKind } from "@pe/host-contracts/node/outward-sends";
import type { OutwardSend } from "@pe/host-contracts/outward-sends";
import { threadPresenceSchema } from "@pe/host-contracts/pe-api";
import type { StateRoot } from "@pe/host-contracts/storage-types";
import { homeLogLines } from "@pe/host-internal/target-homes";
import { HttpRouter } from "effect/http";
import { z } from "zod";
import { stateScope } from "./desktop-config.ts";
import type { Receipt, HostFacts } from "./host-facts.ts";
import { HostLifecycle } from "./host-lifecycle.ts";
import { httpProblems } from "./http-problems.ts";
import { readLines } from "./run-files.ts";
import type { RehearsalOutcomes } from "@pe/host-core/rehearsal";
import type { DesignAlternatives } from "@pe/host-core/history";
import { bindShellInventory } from "./session-inventory.ts";

import {
  ActionJournal,
  AuthorityDb,
  BlobStore,
  CheckpointHistory,
  DesignSelectionResolver,
  ContentStore,
  FactClock,
  HeavyReadCache,
  HomeRead,
  HomesService,
  ReadDoor,
  RequestIdentity,
  RevitFleet,
  RevitRead,
  RunRegistry,
  SpaceObservations,
  SpaceRunner,
  SpaceStagingInbox,
  WorkRead,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";

import type { ShellBasis } from "@pe/host-contracts/agent";
import { settleOnce } from "@pe/runtime/obligation";
import type { CallRouteOwners } from "./call-route.ts";
import {
  acquireContentRoots,
  contentHomes,
  contentHomesFound,
  observeContentRoots,
} from "./content-roots.ts";
import { openHostCatalog } from "./host-catalog.ts";
import { openShellState } from "./places.ts";

import { projectHomeKey } from "@pe/host-core/fleet";
import { Context, Effect, FiberSet, Layer, Stream } from "effect";
import { randomUUID } from "node:crypto";
import { unwatchFile, watchFile } from "node:fs";
import { join } from "node:path";
import { alignBootstrap } from "./bootstrap.ts";
import { PictureCaptureStore } from "./captures-route.ts";
import { createContributionContent } from "./content-catalog.ts";
import { DesktopHostConfig } from "./desktop-config.ts";
import { publishFeedSources } from "./feed.ts";
import type { HomesServices } from "./home-apply.ts";
import { importShippedPods } from "./installed-pods.ts";
import { MachineOwner, hostMachineFace, machineSources, type MachineOptions } from "./machine.ts";
import { readWorkCensus, type NavigationSources } from "./navigation.ts";
import { resolvePodActScript } from "./operation-script.ts";
import { productPagesRoots } from "./page-libraries.ts";
import {
  addCapabilityIconRoutes,
  addPeHttpRoutes,
  createPeRoutes,
  type HostWork,
} from "./pe-routes.ts";
import { createPluginsHandler } from "./plugins-handler.ts";
import { bindPodIndex, stopPackageDiscovery } from "./pod-index.ts";
import { readResource, type DesktopReadRuntime } from "./reads/desktop-reads.ts";
import { configuredApertureGateway } from "./aperture-gateway.ts";
import { boundPrivateProcessor, timeAssist } from "./time/assist.ts";
import { timeDesk } from "./time/desk.ts";
import { serveReadDoorValue } from "./reads/door.ts";
import {
  projectShellTimeline,
  shellTimelineLogFact,
  timelineDesign,
} from "./reads/shell-timeline.ts";
import { registerTimelineSource } from "./reads/work-timeline.ts";
import { ReceiptExport } from "./receipt-export.ts";
import { buildRuns, type NoticeSources } from "./runs.ts";
import { openThreadPointers } from "./thread-pointers.ts";
import { createHomeWriteTimelineSource } from "./tiered-settings.ts";
import { syncImporter } from "./sync-handoff.ts";
import { timelineSyncs } from "./sync-store.ts";
import { readJournalTurnElementNames } from "./turn-element-names.ts";
import { UpdateReader } from "./update-reader.ts";

export type SpaceServices =
  | SpaceObservations
  | SpaceRunner
  | SpaceStagingInbox
  | AuthorityDb
  | BlobStore
  | HeavyReadCache
  | DesignSelectionResolver
  | RehearsalOutcomes
  | FactClock;
export type SdkReading = z.infer<typeof sdkReadingSchema>;

export type ThreadPresence = z.infer<typeof threadPresenceSchema>;

function readOutwardSends(machine: StateRoot): OutwardSend[] {
  const read = readLines(outwardSendsKind.in(machine));
  return read.kind === "ok" ? read.values : [];
}

const makeHostPeRoutes = Effect.fn("peRoutes.make")(function* (
  facts: HostFacts,
  readRecents: Effect.Effect<unknown, unknown>,
  hostWork: HostWork,
  readRuntime: DesktopReadRuntime,
  callOwners: CallRouteOwners,
  readInstances: (request: SdkReading) => Effect.Effect<unknown, unknown>,
  peaActive: (() => boolean) | undefined,
) {
  const config = yield* DesktopHostConfig;
  const fleet = yield* RevitFleet;
  const revitRead = yield* RevitRead;
  const spaceObservations = yield* SpaceObservations;
  const space = yield* Effect.context<SpaceServices>();
  const journal = yield* ActionJournal;
  const readDoor = yield* ReadDoor;
  const history = yield* CheckpointHistory;
  const selections = yield* DesignSelectionResolver;
  const homeRead = yield* HomeRead;
  const workRead = yield* WorkRead;
  const runs = yield* RunRegistry;
  const update = yield* UpdateReader;
  const telemetry = yield* ReceiptExport;
  const homesServices = yield* Effect.context<HomesServices>().pipe(
    Effect.map(Context.pick(HomesService, ContentStore, AuthorityDb, RunRegistry)),
  );
  const hostState = config.stateTree;
  // Promise-shaped route callbacks share the route scope, including in-flight bridge reads.
  const callbacks = yield* FiberSet.make();
  const forkCallback = yield* FiberSet.runtime(callbacks)();
  const runRouteEffect = yield* FiberSet.runtimePromise(callbacks)();
  const runPort = async <A, E>(work: Effect.Effect<A, E>): Promise<A> => {
    const result = await runRouteEffect(Effect.result(work));
    if (result._tag === "Success") return result.success;
    throw result.failure;
  };
  const log = (entry: Effect.Effect<void>) => {
    forkCallback(entry);
  };
  // J5: Revit spools every sync attempt while the host may be down. Import at boot and on each roster.
  const importSyncs = syncImporter(
    join(config.rootPath, "cache", "sync-spool"),
    runPort,
    Context.make(AuthorityDb, yield* AuthorityDb).pipe(Context.add(BlobStore, yield* BlobStore)),
  );
  // Fleet changes, fanned out to the route callbacks that follow the open documents.
  // Also discover `projectHome` once per live non-family document opening via `project.home.get`
  // so `FleetDocument.projectHome` stays populated for project-tier settings & Pod Do-scripts.
  const fleetListeners = new Set<() => void>();
  const probedProjectHomes = new Set<string>();
  yield* Effect.forkScoped(
    Stream.runForEach(fleet.events, (event) =>
      Effect.sync(() => {
        fleetListeners.forEach((listener) => listener());
        if (event.type === "roster") {
          importSyncs();
          for (const doc of event.roster.documents) {
            if (doc.isFamilyDocument !== false || doc.projectHome !== undefined) continue;
            const probeKey = projectHomeKey(doc.act);
            if (probedProjectHomes.has(probeKey)) continue;
            probedProjectHomes.add(probeKey);
            forkCallback(
              revitRead
                .native("project.home.get", {
                  via: null,
                  request: {},
                  target: {
                    kind: "document",
                    key: doc.act.key,
                    fence: doc.act.fence,
                    session: doc.sessionId,
                  },
                })
                .pipe(
                  Effect.provide(FeedDepsNoopLayer),
                  Effect.provideService(RequestIdentity, {
                    requestId: randomUUID(),
                    caller: { kind: "human", via: "local" },
                    readOnly: true,
                  }),
                  Effect.ignore,
                ),
            );
          }
        }
      }),
    ),
  );
  /** A fact whose key is the canonical dep it moves. */
  const canonical = (dep: FeedDep) => facts.append({ kind: "reading", key: dep, dep });
  const pictures = yield* PictureCaptureStore;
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
      const imported = await importShippedPods({
        captures: pictures,
        homesServices,
        signal,
      });
      const refused = imported.outcomes.filter((outcome) => outcome.outcome === "refused");
      if (refused.length)
        throw Error(
          `Shipped Pod import refused: ${refused.map((outcome) => outcome.reason).join("; ")}`,
        );
    },
  });
  bindPodIndex(content.lifecycle);
  // The workspace's admissions are built before the HTTP mount. Static routes use their contracts.
  const admittedRoutes: AdmittedRoutes = () => hostWork.workspace.admittedRoutes();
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
  hostWork.pointers.bind(pointers);
  const navigationSources = {
    contexts: () => [],
    subscribe: (notify) => {
      fleetListeners.add(notify);
      return () => void fleetListeners.delete(notify);
    },
    documents: async () =>
      (await runRouteEffect(fleet.roster)).documents.map((document) => ({
        key: document.act.key,
        session: document.sessionId,
        fence: document.act.fence,
        address: document.address ?? null,
        projectHome: document.projectHome ?? null,
      })),
  } satisfies NavigationSources;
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
        routes.workspace.subscribe(readWorks),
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
  const machineSpec = {
    sources: machineSources(journal, fleet, update, config, (yield* HostLifecycle).handle),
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
      automaticUpdates: config.lane === "installed" && peaActive ? { peaActive } : undefined,
    } satisfies MachineOptions,
  };
  const { catalog, scopedPointer, scopedPages } = yield* openHostCatalog({
    readRecents,
    fleet,
    revitRead,
    content,
    hostWork,
    runRouteEffect,
  });
  contributionChanged = () => {
    contributionPublication = catalog.changed({ kind: "content" });
    // The Pods home's members are what `local:pod.*` leaves read: their change is its fact.
    canonical(feedDep.home("pods"));
  };
  const authorityDb = yield* AuthorityDb;
  const designs = yield* Effect.context<
    | CheckpointHistory
    | DesignAlternatives
    | RehearsalOutcomes
    | AuthorityDb
    | BlobStore
    | SpaceObservations
  >();
  // The composition root's one activity reader (with the Tray cutoff) serves the read door, Pea
  // and the time desk. Never construct a second.
  const readActivity = readRuntime.shellActivity;
  if (!readActivity) throw new TypeError("The activity reader is set before the Pe routes.");
  const routes = createPeRoutes({
    shell,
    journal,
    runRouteEffect,
    alignBootstrap: (raw, by, identity) =>
      runRouteEffect(
        alignBootstrap(raw, by, journal).pipe(
          Effect.provide(FeedDepsNoopLayer),
          Effect.provideService(HomeRead, homeRead),
          Effect.provideService(RevitRead, revitRead),
          Effect.provideService(WorkRead, workRead),
          Effect.provideService(RequestIdentity, identity),
        ),
      ),
    workspace: hostWork.workspace,
    runSpace: (work) => runPort(Effect.provideContext(work, space)),
    seq: () => facts.last,
    readGraph: (raw, headers, identity) =>
      runRouteEffect(
        serveReadDoorValue(readDoor, history, raw, headers).pipe(
          Effect.provideService(RequestIdentity, identity),
        ),
      ),
    turnElementNames: (request) =>
      runRouteEffect(
        readJournalTurnElementNames(request, (operation, req, target) =>
          revitRead
            .native(operation, {
              via: null,
              request: req,
              target: { kind: "document", key: target.key, fence: target.fence },
            })
            .pipe(
              Effect.map((value) => ({ value, target: { ranOn: target } })),
              Effect.provide(FeedDepsNoopLayer),
              Effect.provideService(RequestIdentity, {
                requestId: randomUUID(),
                caller: { kind: "human", via: "local" },
                readOnly: true,
              }),
            ),
        ).pipe(
          Effect.provideService(ActionJournal, journal),
          Effect.provideService(AuthorityDb, authorityDb),
          Effect.provideService(RequestIdentity, {
            requestId: randomUUID(),
            caller: { kind: "human", via: "local" },
            readOnly: true,
          }),
        ),
      ),
    navigation: navigationSources,
    capabilityCatalog: catalog,
    podIconPackages: async (scope) => content.scopedPackages(await scopedPointer(scope)),
    revitCommandIcon: catalog.revitCommandIcon,
    capabilityAct: {
      run: runPort,
      owners: callOwners,
      fleet,
      journal,
      runs,
      workspace: hostWork.workspace,
      readInstances,
      pages: async (scope) => {
        const pointer = scope.documentKey ? await scopedPointer(scope) : null;
        return pointer === undefined ? [] : (await scopedPages(scope, pointer, true)).rows;
      },
      script: async (key, scope, page) =>
        resolvePodActScript(key, page, scope.documentKey ? await scopedPointer(scope) : undefined),
    },
    // Bytes, not a list: a member read waits for any rebuild a change signal started.
    contributionRead: async (key, hash) => {
      await content.settled();
      return content.member(key, hash);
    },
    telemetry,
    navigationLog: (receipt, join) =>
      log(Effect.logInfo("Place navigation", { ...receipt, ...join })),
    noticesPresence: (caller, presence) => register.beat(caller, presence),
    homesServices,
    time: timeDesk({
      authority: authorityDb,
      readActivity,
      gateway: configuredApertureGateway,
    }),
    timeAssist: timeAssist({
      authority: authorityDb,
      readActivity,
      processor: boundPrivateProcessor,
    }),
  });
  readRuntime.resource = (request) =>
    readResource(request, {
      fleet,
      journal,
      shell,
      workspace: routes.workspace,
      navigation: navigationSources,
      catalog,
      pointers,
    });
  readRuntime.workspace = routes.workspace;
  readRuntime.journal = journal;
  readRuntime.fleet = fleet;
  readRuntime.openDocuments = navigationSources.documents;
  readRuntime.shellTimeline = async (rawArgs, access) => {
    const { document } = shellTimelineArgsSchema.parse(rawArgs);
    const { entries } = facts.read(0, (entry) => shellTimelineLogFact(entry));
    const keys = new Set([document]);
    for (const { event } of entries) {
      if (
        event.kind === "document-lifecycle" &&
        event.action === "document-moved" &&
        event.next &&
        keys.has(event.document)
      ) {
        keys.add(event.next);
      }
    }
    const workHistory = await Promise.all(
      [...keys].map((key) => routes.workspace.documentWorkHistory(key)),
    );
    const syncs = await runPort(timelineSyncs([...keys]).pipe(Effect.provideContext(designs)));
    // History points, alternatives and pins, joined by ID from their durable owners (zero Revit).
    // They are local History: a caller who may not keep it sees the Timeline without them.
    const design = access.localHistory
      ? await runPort(timelineDesign([...keys]).pipe(Effect.provideContext(designs)))
      : undefined;
    return {
      view: projectShellTimeline(document, workHistory.flat(), entries, [], syncs, design),
      documents: [...keys],
    };
  };
  const stopFeedSources = yield* publishFeedSources(facts, {
    workspace: routes.workspace,
    fleet,
  });
  const stopShellFeed = shell.subscribe((transfer) => {
    const domains = new Set(transfer.frames.map((frame) => frame.domain));
    if (domains.has("Machine")) canonical(feedDep.machine);
    if (domains.has("Inventory")) canonical(feedDep.inventory);
    // Every transfer moves `shell`, a Work one too: a thread's Works (`thread-work`) hold no Work
    // dep of their own, so the Work fact alone would never reach them.
    canonical(feedDep.shell);
  });
  // Home writes are a Timeline source of this host, registered here and released with it.
  const stopHomeWriteTimeline = registerTimelineSource(
    createHomeWriteTimelineSource(homesServices),
  );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      stopFeedSources();
      stopShellFeed();
      stopHomeWriteTimeline();
    }),
  );
  const plugins = {
    close: async () => {
      await content.close();
      stopPackageDiscovery();
      bindPodIndex(undefined);
    },
    fetch: createPluginsHandler(content, () => contributionPublication),
  };
  return {
    routes,
    selections,
    machineSpec,
    register,
    plugins,
    shell,
    inventoryInput,
  };
});

export const peRoutesLayer = (
  facts: HostFacts,
  readRecents: Effect.Effect<unknown, unknown>,
  hostWork: HostWork,
  readRuntime: DesktopReadRuntime,
  callOwners: CallRouteOwners,
  readInstances: (request: SdkReading) => Effect.Effect<unknown, unknown>,
  peaActive?: () => boolean,
) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      const fleet = yield* RevitFleet;
      const { routes, selections, machineSpec, register, plugins, shell, inventoryInput } =
        yield* makeHostPeRoutes(
          facts,
          readRecents,
          hostWork,
          readRuntime,
          callOwners,
          readInstances,
          peaActive,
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
        pe: routes.handle,
        plugins: plugins.fetch,
      };
      yield* addCapabilityIconRoutes(router, routes);
      yield* addPeHttpRoutes(router, handlers, selections);
    }),
  ).pipe(Layer.provide(httpProblems));
