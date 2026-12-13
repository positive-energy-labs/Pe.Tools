import { HttpRouter } from "effect/http";
import { bindShellInventory } from "./session-inventory.ts";
import { httpProblems } from "./http-problems.ts";
import type { AdmittedRoutes, Receipt } from "@pe/host-contracts/agent";
import {
  WORK_TIMELINE_READ,
  actionAdmissionSchema,
  feedDep,
  type FeedDep,
  discoveryMachine,
  shellTimelineArgsSchema,
} from "@pe/host-contracts/agent";
import {
  ActionJournal,
  AuthorityDb,
  CheckpointHistory,
  ContentStore,
  FactClock,
  HeavyReadCache,
  HomeRead,
  HomesService,
  IN_PROC_BASE_URL,
  ReadDoor,
  Refused,
  RequestIdentity,
  RevitFleet,
  RevitRead,
  RunRegistry,
  WorkRead,
  WorkRoutes,
  WorkWrite,
  writer,
  type RequestIdentityValue,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { RouteWorkspace } from "@pe/runtime";
import { homeLogLines } from "@pe/host-contracts/node/product-paths";
import { stateScope } from "@pe/host-contracts/node/service-identity";
import { bindHostOrigin } from "@pe/runtime/context";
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
import { Context, Effect, FiberSet, Layer, Stream } from "effect";
import { unwatchFile, watchFile } from "node:fs";
import { alignBootstrap } from "./bootstrap.ts";
import { PictureCaptureStore } from "./captures-route.ts";
import { createContributionContent } from "./content-catalog.ts";
import { DesktopHostConfig, type DesktopHostConfigValue } from "./desktop-config.ts";
import { HostDocumentMarks } from "./document-marks.ts";
import { runPods } from "./pod-command-helpers.ts";
import { importShippedPods } from "./installed-pods.ts";
import { MachineOwner, hostMachineFace, machineSources, type MachineOptions } from "./machine.ts";
import { readWorkCensus, type NavigationSources } from "./navigation.ts";
import { resolvePodActScript } from "./operation-script.ts";
import { productPagesRoots } from "./page-libraries.ts";
import {
  addCapabilityIconRoutes,
  addPeHttpRoutes,
  peOwnerHandler,
  createPeRoutes,
  type HostWork,
} from "./pe-routes.ts";
import { createPluginsHandler } from "./plugins-handler.ts";
import { bindPodIndex, stopPackageDiscovery } from "./pod-index.ts";
import { ReceiptExport, type ReceiptExporter } from "./receipt-export.ts";
import { openHostFacts, publishFeedSources } from "./feed.ts";
import { projectHomeKey } from "@pe/host-core/fleet";
import { readResource, type DesktopReadRuntime } from "./reads/desktop-reads.ts";
import { serveReadDoorValue } from "./reads/door.ts";
import { buildRuns, type NoticeSources } from "./runs.ts";
import type { HomesServices } from "./home-apply.ts";
import { openThreadPointers } from "./thread-pointers.ts";
import { createHomeWriteTimelineSource, onSettingWritten } from "./tiered-settings.ts";
import { projectShellTimeline, shellTimelineLogFact } from "./reads/shell-timeline.ts";
import { registerTimelineSource } from "./reads/work-timeline.ts";
import { readJournalTurnElementNames } from "./turn-element-names.ts";
import { UpdateReader } from "./update-reader.ts";
import { makeInstalledUpdateReader } from "./update-route.ts";
import { randomUUID } from "node:crypto";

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
  readonly factClock: FactClock["Service"];
  readonly homes: HomesService["Service"];
  readonly homeRead: HomeRead["Service"];
  readonly homesServices: Context.Context<HomesServices>;
  readonly workRead: WorkRead["Service"];
  readonly workWrite: WorkWrite["Service"];
  readonly workRoutes: WorkRoutes["Service"];
}

function* hostPeRoutes(
  hostBaseUrl: string | (() => string),
  core: HostPeCore,
  registrationsFactory: typeof createRouteRegistrations = createRouteRegistrations,
  update: UpdateReader["Service"] = makeInstalledUpdateReader(),
  hostWork?: HostWork,
  telemetry: ReceiptExporter = missingTelemetry(),
  readRuntime?: DesktopReadRuntime,
) {
  const { config, fleet, revitRead, journal, readDoor, history } = core;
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
  // The core journal commits `host_fact` rows; this tail is how they reach the Register (P-049),
  // and every `HostFacts.append` advances `FactClock` synchronously with its exact committed seq (P-066, P-074).
  const facts = yield* openHostFacts((entries) => {
    for (const { dep, seq } of entries) {
      core.factClock.commitSync(dep, seq);
    }
  });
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
  const marks = yield* HostDocumentMarks;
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
        homesServices: core.homesServices,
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
    documents: async () =>
      (await runRouteEffect(fleet.roster)).documents.map((document) => ({
        key: document.act.key,
        session: document.sessionId,
        fence: document.act.fence,
        address: document.address ?? null,
        projectHome: document.projectHome ?? null,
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
    sources: machineSources(journal, fleet, update, config),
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
    fleet,
    revitRead,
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
  const authorityDb = yield* AuthorityDb;
  const routes = createPeRoutes({
    shell,
    journal,
    runRouteEffect,
    alignBootstrap: (raw, by, identity) =>
      runRouteEffect(
        alignBootstrap(raw, by, journal).pipe(
          Effect.provide(FeedDepsNoopLayer),
          Effect.provideService(HomeRead, core.homeRead),
          Effect.provideService(RevitRead, revitRead),
          Effect.provideService(WorkRead, core.workRead),
          Effect.provideService(RequestIdentity, identity),
        ),
      ),
    workspace:
      hostWork?.workspace ??
      new RouteWorkspace({
        registrations,
        workRead: core.workRead,
        workWrite: core.workWrite,
        workRoutes: core.workRoutes,
        run: runRouteEffect,
      }),
    registrations,
    stateRoot: config.rootPath,
    seq: () => facts.last,
    readGraph: (raw, headers, identity) =>
      runRouteEffect(
        serveReadDoorValue(readDoor, history, raw, headers).pipe(
          Effect.provideService(
            RequestIdentity,
            identity ?? {
              requestId: randomUUID(),
              caller: { kind: "human", via: "local" },
              readOnly: true,
            },
          ),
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
      // Every internal capabilityAct hop (`resolveDocumentScope`, `runCapability`, `/call`,
      // `/actions`, `/ops`) binds a private `*.pe.invalid` origin backed by the host's in-process
      // door under the caller's own `RequestIdentity` — zero unauthenticated loopback HTTP (D-005).
      hostBaseUrl: (caller) => {
        const inProc = readRuntime?.inProc;
        if (!inProc) {
          throw new Refused({
            problem: "host.inproc-unavailable",
            status: 503,
            message: "The in-process Pe door is unavailable for capability execution.",
          });
        }
        const readOnly =
          caller.kind === "anonymous" ||
          (caller.kind === "external-mcp" && caller.label === "t3-client");
        const id: RequestIdentityValue = Object.freeze({
          requestId: randomUUID(),
          caller,
          readOnly,
        });
        return bindHostOrigin(async (req) => {
          const url = new URL(req.url);
          const body =
            req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
          return inProc.handle(
            new Request(new URL(`${url.pathname}${url.search}`, IN_PROC_BASE_URL), {
              method: req.method,
              headers: req.headers,
              body,
              signal: req.signal,
              redirect: req.redirect,
            }),
            id,
          );
        });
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
    homesServices: core.homesServices,
  });
  if (readRuntime) {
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
    readRuntime.openDocuments = async () =>
      (await runRouteEffect(fleet.roster)).documents.map((document) => ({
        key: document.act.key,
        session: document.sessionId,
        fence: document.act.fence,
        address: document.address ?? null,
        projectHome: document.projectHome ?? null,
      }));
    readRuntime.shellTimeline = async (rawArgs) => {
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
      return projectShellTimeline(document, workHistory.flat(), entries, []);
    };
  }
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
  const stopHomeWriteTimeline = registerTimelineSource(
    createHomeWriteTimelineSource(core.homesServices),
  );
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
      bindPodIndex(undefined);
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

/** {@link makeHostPeRoutes} on the host's router, wired onto `@pe/host-core` services directly. */
export const peRoutesLayer = (
  hostBaseUrl: () => string,
  registrationsFactory?: Parameters<typeof makeHostPeRoutes>[2],
  hostWork?: HostWork,
  readRuntime?: DesktopReadRuntime,
) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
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
        pe: peOwnerHandler(routes),
        plugins: plugins.fetch,
      };
      yield* addCapabilityIconRoutes(router, routes);
      yield* addPeHttpRoutes(router, handlers, history);
    }),
  ).pipe(Layer.provide(httpProblems));
