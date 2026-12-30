import {
  discoveryMachine,
  feedDep,
  sdkReadingSchema,
  shellTimelineArgsSchema,
  type FeedDep,
  type MachineSession,
} from "@pe/host-contracts/agent";
import { outwardSendsKind } from "@pe/host-contracts/node/outward-sends";
import type { OutwardSend } from "@pe/host-contracts/outward-sends";
import { threadPresenceSchema } from "@pe/host-contracts/pe-api";
import type { StateRoot } from "@pe/host-contracts/storage-types";
import { homeLogLines } from "@pe/host-internal/target-homes";
import { HttpRouter } from "effect/http";
import { z } from "zod";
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
  HomesService,
  ReadDoor,
  RequestIdentity,
  RevitFleet,
  RevitRead,
  RunRegistry,
  SpaceObservations,
  SpaceRunner,
  SpaceStagingInbox,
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

import { projectHomeKey, type FleetDocument } from "@pe/host-core/fleet";
import { Clock, Context, Effect, FiberSet, Layer, Schedule, Stream } from "effect";
import { randomUUID } from "node:crypto";
import { unwatchFile, watchFile } from "node:fs";
import { join } from "node:path";
import { PictureCaptureStore } from "./captures-route.ts";
import { createContributionContent } from "./content-catalog.ts";
import { createDocumentsCatalog } from "./documents-catalog.ts";
import { captureLivePage } from "./page-capture.ts";
import {
  findPeProduct,
  PE_TOOLS_PRODUCT_ID,
  pinRefusal,
  RevitOperatorClient,
} from "./local/revit-transport.ts";
import { DesktopHostConfig } from "./desktop-config.ts";
import { publishFeedSources } from "./feed.ts";
import { openedProjectFolders } from "./file-homes.ts";
import { openCitation, type DecisionService } from "./decisions-verbs.ts";
import { lastPersonState, signInKeeper } from "./last-person.ts";
import type { HomesServices } from "./home-apply.ts";
import { importShippedPods } from "./installed-pods.ts";
import { MachineOwner, machineSources } from "./machine.ts";
import { readWorkCensus } from "./navigation.ts";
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
import { podReadings } from "./pod-readings.ts";
import { Readings } from "@pe/host-core/readings";
import { readResource, type DesktopReadRuntime } from "./reads/desktop-reads.ts";
import { serveReadDoorValue } from "./reads/door.ts";
import {
  projectShellTimeline,
  shellTimelineLogFact,
  timelineDesign,
} from "./reads/shell-timeline.ts";
import { hostTimeline } from "./reads/work-timeline.ts";
import type { PodAutomationsService } from "./pod-jobs.ts";
import { storeObserved } from "./observed.ts";
import { ReceiptExport } from "./receipt-export.ts";
import { buildRuns, type NoticeSources } from "./runs.ts";
import { openThreadPointers } from "./thread-pointers.ts";
import { createHomeWriteTimelineSource } from "./tiered-settings.ts";
import { syncImporter } from "./sync-handoff.ts";
import { timelineSyncs } from "./sync-store.ts";
import { readJournalTurnElementNames } from "./turn-element-names.ts";
import { UpdateReader } from "./update-route.ts";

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

export const desktopMachineLayer = (peaActive?: () => boolean) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const config = yield* DesktopHostConfig;
      const telemetry = yield* ReceiptExport;
      const sources = machineSources(
        yield* RevitFleet,
        yield* RevitOperatorClient,
        yield* UpdateReader,
        config,
        (yield* HostLifecycle).handle,
      );
      return MachineOwner.layer(sources, {
        yearsState: config.stateTree().directory("host", config.serviceName),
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
      });
    }),
  );

const makeHostPeRoutes = Effect.fn("peRoutes.make")(function* (
  facts: HostFacts,
  readRecents: Effect.Effect<unknown, unknown>,
  hostWork: HostWork,
  readRuntime: DesktopReadRuntime,
  callOwners: CallRouteOwners,
  readInstances: (request: SdkReading) => Effect.Effect<unknown, unknown>,
  localOrigin?: () => string,
  automations?: PodAutomationsService,
) {
  const config = yield* DesktopHostConfig;
  const fleet = yield* RevitFleet;
  const revitRead = yield* RevitRead;
  const spaceObservations = yield* SpaceObservations;
  const space = yield* Effect.context<SpaceServices>();
  const decisionServices = yield* Effect.context<DecisionService>();
  const journal = yield* ActionJournal;
  const readDoor = yield* ReadDoor;
  const history = yield* CheckpointHistory;
  const selections = yield* DesignSelectionResolver;
  const runs = yield* RunRegistry;
  const telemetry = yield* ReceiptExport;
  const homesServices = yield* Effect.context<HomesServices>().pipe(
    Effect.map(Context.pick(HomesService, ContentStore, AuthorityDb, RunRegistry)),
  );
  const hostState = config.stateTree;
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
  const importSyncs = syncImporter(
    join(config.rootPath, "cache", "sync-spool"),
    runPort,
    Context.make(AuthorityDb, yield* AuthorityDb).pipe(Context.add(BlobStore, yield* BlobStore)),
  );
  readRuntime.importSyncs = importSyncs;
  const probedProjectHomes = new Set<string>();
  const probeProjectHomes = (documents: readonly FleetDocument[]) => {
    for (const doc of documents) {
      if (doc.isFamilyDocument !== false || doc.projectHome !== undefined) continue;
      const probeKey = projectHomeKey(doc.act);
      if (probedProjectHomes.has(probeKey)) continue;
      probedProjectHomes.add(probeKey);
      const probeAgainIfChanged = Effect.map(fleet.roster, (roster) => {
        probedProjectHomes.delete(probeKey);
        probeProjectHomes(
          roster.documents.filter(
            (now) =>
              projectHomeKey(now.act) === probeKey && now.changeRevision !== doc.changeRevision,
          ),
        );
      });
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
            Effect.tapError(() => probeAgainIfChanged),
            Effect.ignore,
          ),
      );
    }
  };
  const machineState = lastPersonState(config);
  const keepSignIns = signInKeeper(machineState);
  yield* Effect.forkScoped(
    Stream.runForEach(fleet.events, (event) =>
      Effect.sync(() => {
        if (event.type === "roster") {
          importSyncs();
          keepSignIns(event.roster.documents);
          probeProjectHomes(event.roster.documents);
        }
      }),
    ),
  );
  const canonical = (dep: FeedDep) => facts.append({ kind: "reading", key: dep, dep });
  const pictures = yield* PictureCaptureStore;
  const rootsOwner = acquireContentRoots();
  yield* Effect.addFinalizer(() => Effect.sync(rootsOwner.close));
  for (const line of homeLogLines(contentHomesFound())) yield* Effect.logInfo(line);
  let contributionChanged = () => {};
  let contributionPublication = Promise.resolve();
  const content = createContributionContent({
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
  const openDocuments = async () =>
    (await runRouteEffect(fleet.roster)).documents.map((document) => ({
      key: document.act.key,
      session: document.sessionId,
      fence: document.act.fence,
      address: document.address ?? null,
      projectHome: document.projectHome ?? null,
    }));
  const shell = openShellState(hostState());
  const inventoryInput: { current?: object; committed?: object } = {};
  type Census = {
    inputs: { Inventory: ShellBasis };
    roster: object | undefined;
    value: NonNullable<NoticeSources["machine"]>;
  };
  let committedMachine: Census | undefined;
  let pendingMachine: Census | undefined;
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
  const machine = yield* MachineOwner;
  const { catalog, scopedPointer, scopedPages } = yield* openHostCatalog({
    readRecents,
    fleet,
    revitRead,
    content,
    hostWork,
    runRouteEffect,
  });
  const published = podReadings(yield* Readings, (name, document) =>
    canonical(feedDep.reading(name, document)),
  );
  void content.lifecycle.ready.then(published.follow);
  contributionChanged = () => {
    published.follow();
    contributionPublication = catalog.changed({ kind: "content" });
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
  const timeline = hostTimeline(
    hostWork.workspace,
    openDocuments,
    createHomeWriteTimelineSource(homesServices),
  );
  const hostConfig = yield* DesktopHostConfig;
  const operator = yield* RevitOperatorClient;
  const documentsCatalog = createDocumentsCatalog({
    machine: machine.current,
    readRecents: () => runRouteEffect(readRecents),
    readCloudSearch: async (selector) => {
      const sessions = await operator.listSessions();
      const match = sessions.find((s) =>
        selector.sessionId
          ? s.launchId === selector.sessionId
          : selector.pid
            ? s.process?.pid === selector.pid
            : false,
      );
      const pinned = match && pinRefusal(hostConfig, match.launchId);
      if (pinned) throw Error(pinned);
      const pipeName = match ? findPeProduct(match)?.pipeName : null;
      if (!pipeName) return { result: { entries: [] } };
      const pipe = operator.forPipe(pipeName, PE_TOOLS_PRODUCT_ID);
      const recent = await pipe.listCloudRecent();
      const regionByProject = new Map(
        recent.entries
          .filter((entry) => entry.projectGuid && entry.region)
          .map((entry) => [entry.projectGuid!, entry.region!]),
      );
      const projectIds = [
        ...new Set(recent.entries.map((entry) => entry.projectGuid).filter(Boolean)),
      ];
      const searched = await Promise.all(
        projectIds.map((projectId) =>
          pipe
            .searchCloud({ projectId, fileExtension: ".rvt" })
            .then((result) => result.entries)
            .catch(() => []),
        ),
      );
      const flat = searched.flat();
      if (flat.length > 0) {
        return {
          result: {
            entries: flat.map((entry) => {
              const cloudRegion =
                (entry as { readonly cloudRegion?: string | null; readonly region?: string | null })
                  .cloudRegion ??
                (entry as { readonly region?: string | null }).region ??
                (entry.projectGuid ? regionByProject.get(entry.projectGuid) : undefined) ??
                "US";
              return {
                kind: "model",
                name: entry.displayName,
                path: entry.folderPath
                  ? `${entry.folderPath}/${entry.displayName}`
                  : entry.displayName,
                selector: entry.modelGuid ?? entry.itemId,
                exactSource:
                  entry.projectGuid && entry.modelGuid
                    ? `cld://${cloudRegion}/{${entry.projectGuid}}p/{${entry.modelGuid}}${encodeURIComponent(entry.displayName)}`
                    : null,
              };
            }),
          },
        };
      }
      return {
        result: {
          entries: recent.entries.map((entry) => ({
            kind: "model",
            name: entry.title ?? entry.modelGuid,
            path: entry.localPath,
            selector: entry.modelGuid,
            exactSource: entry.localPath,
          })),
        },
      };
    },
  });
  const routes = createPeRoutes({
    shell,
    timeline,
    parameters: hostWork.parameters,
    runRouteEffect,
    workspace: hostWork.workspace,
    listDocuments: () => documentsCatalog.list(),
    capturePage: (input) =>
      captureLivePage({
        ...input,
        fetchOrigin: localOrigin?.(),
        runtimeService: hostConfig.serviceName,
        captures: pictures,
      }),
    openCitation: (...cited) => runPort(openCitation(decisionServices)(...cited)),
    runSpace: (work) => runPort(Effect.provideContext(work, space)),
    seq: () => facts.last,
    observe: (body) =>
      runRouteEffect(
        authorityDb.tx("activity.observe", (tx) => storeObserved(tx, body, Date.now())),
      ),
    ...(automations
      ? {
          peaRun: (body) => automations.runPea(body),
          listAutomations: () => automations.list(),
          configureAutomations: (body) => automations.configure(body),
        }
      : {}),
    readGraph: (raw, headers, identity) =>
      runRouteEffect(
        serveReadDoorValue(readDoor, history, raw, headers, ({ target, run, requestId }) =>
          telemetry
            .recordEffect(
              { kind: "document-read", target, run },
              { requestId, ...telemetry.callerReceiptJoin(identity.caller) },
            )
            .pipe(Effect.asVoid, Effect.ignore),
        ).pipe(Effect.provideService(RequestIdentity, identity)),
      ),
    turnElementNames: (request, identity) =>
      runRouteEffect(
        readJournalTurnElementNames(
          request,
          (operation, req, target) =>
            revitRead
              .native(operation, {
                via: null,
                request: req,
                target: { kind: "document", key: target.key, fence: target.fence },
              })
              .pipe(
                Effect.map((answer) => ({ value: answer.body, target: { ranOn: target } })),
                Effect.provide(FeedDepsNoopLayer),
              ),
          () => fleet.roster.pipe(Effect.map((roster) => roster.documents.map((doc) => doc.act))),
        ).pipe(
          Effect.provideService(ActionJournal, journal),
          Effect.provideService(AuthorityDb, authorityDb),
          Effect.provideService(RequestIdentity, identity),
        ),
      ),
    openDocuments,
    projectFolders: () => openedProjectFolders(machineState),
    freshPods: async () => {
      if (!(await content.lifecycle.catchUp())) return;
      await content.settled();
      await contributionPublication;
    },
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
      machine: () =>
        committedMachine &&
        holds(committedMachine) &&
        shell.read().Machine.outcome.kind === "success"
          ? committedMachine.value
          : null,
      readInstances,
      pages: async (scope) => {
        const pointer = scope.documentKey ? await scopedPointer(scope) : null;
        return pointer === undefined ? [] : (await scopedPages(scope, pointer, true)).rows;
      },
      script: async (key, scope, page) =>
        resolvePodActScript(key, page, scope.documentKey ? await scopedPointer(scope) : undefined),
    },
    contributionRead: async (key, hash) => {
      await content.settled();
      return content.member(key, hash);
    },
    telemetry,
    navigationLog: (receipt, join) =>
      log(Effect.logInfo("Place navigation", { ...receipt, ...join })),
    publishReading: async (pod, body) => {
      await content.settled();
      return published.put(pod, body, (await runRouteEffect(fleet.roster)).documents);
    },
    noticesPresence: (caller, presence) => register.beat(caller, presence),
    homesServices,
    shareStateDir: hostState().state,
  });
  readRuntime.resource = (request) =>
    readResource(request, {
      fleet,
      journal,
      shell,
      workspace: routes.workspace,
      openDocuments,
      catalog,
      machine,
      recents: readRecents,
      pointers,
    });
  readRuntime.workspace = routes.workspace;
  readRuntime.timeline = timeline;
  readRuntime.fleet = fleet;
  readRuntime.shellTimeline = async (rawArgs, identified) => {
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
    await importSyncs();
    const syncs = await runPort(timelineSyncs([...keys]).pipe(Effect.provideContext(designs)));
    const design = identified
      ? await runPort(timelineDesign([...keys]).pipe(Effect.provideContext(designs)))
      : undefined;
    return {
      view: projectShellTimeline(document, workHistory.flat(), entries, syncs, design),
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
    canonical(feedDep.shell);
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      stopFeedSources();
      stopShellFeed();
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
  const releaseRegister = register.start();
  yield* Effect.addFinalizer(() => Effect.sync(releaseRegister));
  yield* machine.start(() => {
    const inputs = censusInputs();
    const roster = inventoryInput.committed;
    return (value) => {
      if (!shell.matches(inputs) || roster !== inventoryInput.current) return;
      pendingMachine = { inputs: { Inventory: inputs.Inventory }, roster, value };
      changed();
    };
  });
  const dialogSig = (rows: readonly MachineSession["row"][] | undefined) =>
    (rows ?? [])
      .flatMap((r) =>
        r.dialogs?.length && r.process ? [JSON.stringify([r.process.pid, r.dialogs])] : [],
      )
      .join("|");
  yield* Effect.forkScoped(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const published = dialogSig(machine.current().revit.sessions?.map((s) => s.row));
      const running = (yield* journal.read({})).some(
        (r) => r.state === "running" && now - Date.parse(r.startedAt) >= 3_000,
      );
      if (!running && !published) return;
      const rows = yield* machine.scanSessions().pipe(Effect.catch(() => Effect.succeed(null)));
      if (rows && dialogSig(rows) !== published) machine.notify();
    }).pipe(Effect.repeat(Schedule.spaced("3 seconds"))),
  );
  yield* bindShellInventory(
    fleet,
    shell,
    inventoryInput,
    (moves, commit) => routes.workspace.applyDocumentLineage(moves, commit),
    machine,
  );
  yield* Effect.addFinalizer(() => Effect.promise(() => plugins.close()));
  return { routes, selections, plugins };
});

export const peRoutesLayer = (...args: Parameters<typeof makeHostPeRoutes>) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      const { routes, selections, plugins } = yield* makeHostPeRoutes(...args);
      const handlers = {
        pe: routes.handle,
        plugins: plugins.fetch,
      };
      yield* addCapabilityIconRoutes(router, routes);
      yield* addPeHttpRoutes(router, handlers, selections);
    }),
  ).pipe(Layer.provide(httpProblems));
