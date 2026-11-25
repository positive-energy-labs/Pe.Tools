import type { ObservationFiles } from "@pe/host-internal/observation-files";
import { stateScope } from "@pe/host-contracts/service-identity";
import {
  acquireContentRoots,
  contentHomes,
  contentHomesFound,
  contentRootsUnavailable,
  observeContentRoots,
} from "./content-roots.ts";
import { homeLogLines } from "@pe/host-contracts/product-paths";
import { targetHomes } from "@pe/host-internal/target-homes";
import { openShellState } from "./places.ts";
import type { ShellVector } from "../../../packages/agent-contracts/src/shell-state.ts";
import { settleOnce } from "@pe/runtime/obligation";
import type { Receipt } from "@pe/agent-contracts";
import { addressSchema, discoveryMachine, documentKeySchema } from "@pe/agent-contracts";

import { peRouteUrl } from "@pe/agent-contracts/pe-api";
import { matchPeRoute } from "@pe/mcps/product-catalog";
import {
  createCapabilityCatalogSource,
  createRouteRegistrations,
  peaAgentInstructions,
} from "@pe/mcps";
import { Cause, Effect, Exit, FiberSet, Scheduler } from "effect";
import { unwatchFile, watchFile } from "node:fs";
import { notices as storedNotices } from "@pe/host-contracts/kinds";
import { RevitBridge } from "@pe/host-internal/bridge";
import { PictureCaptureStore } from "./captures-route.ts";
import { HostDocumentMarks } from "./document-marks.ts";
import { runPods } from "./family-actions.ts";
import { ActionJournalService, HostLogService } from "./receipt-services.ts";
import { peaMcpServer } from "./harness/adapter.ts";
import { createProviders } from "./harness/providers.ts";
import { Spawner } from "./harness/spawner.ts";
import { makeHarnessThreads } from "./harness/threads.ts";
import {
  captureUserShellPath,
  userCodexConfigPath,
  userCodexMcpServers,
  writePeaCodexProjectConfig,
} from "./harness/user-shell.ts";
import { hostOwnership, hostState } from "./host-ownership.ts";
import { HostInputContext } from "./input-context.ts";
import { importShippedPods } from "./installed-pods.ts";
import type { MachineShareAdapter } from "./machine.ts";
import { hostMachineFace, machineForRead, type MachineOptions, machineSources } from "./machine.ts";

import { readNavigation, type NavigationSources } from "./navigation.ts";
import { createNoticeFeed, noticeRows, type NoticeSources } from "./notice-feed.ts";
import { observePageTarget } from "./pages-route.ts";
import { bindPackageLifecycle } from "./package-lifecycle.ts";
import { bindPackageScanLogger, packageScanLog } from "./packages.ts";
import { productPagesRoots } from "./page-libraries.ts";
import { createPluginsHandler } from "./plugins-handler.ts";
import { stopPackageDiscovery } from "./pod-capture.ts";
import { createThreadReceiptAdapter, type ReceiptExporter } from "./receipt-export.ts";
import { hostResourceObserver, markReadings } from "./resource-adapters.ts";
import { fileRouteDocumentStore } from "./route-document-store.ts";
import { RunRegistry } from "./run-registry.ts";
import { createScheduledTasks, scheduledTasksKind } from "./scheduled-tasks.ts";
import { eligibleThreads, threadHistory } from "./thread-history.ts";
import { UpdateReader } from "./update-reader.ts";
import { makeInstalledUpdateReader } from "./update-route.ts";
import { createContributionContent, createPeRoutes, type HostWork } from "./pe-routes.ts";

/** The exporter a route needs but its composition did not provide; reading it is a wiring fault. */
const missingTelemetry = (): ReceiptExporter => {
  throw Error("Receipt export is unavailable: provide ReceiptExport.");
};
function* hostPeRoutes(
  hostBaseUrl: string,
  bridge: RevitBridge["Service"] | undefined,
  runs: RunRegistry["Service"],
  registrationsFactory: typeof createRouteRegistrations = createRouteRegistrations,
  update: UpdateReader["Service"] = makeInstalledUpdateReader(),
  share?: MachineShareAdapter,
  hostWork?: HostWork,
  captures?: ObservationFiles,
  telemetry: ReceiptExporter = missingTelemetry(),
) {
  const runtime = yield* Effect.context<never>();
  // Promise-shaped route callbacks share the route scope, including in-flight bridge reads.
  const callbacks = yield* FiberSet.make();
  const forkCallback = yield* FiberSet.runtime(callbacks)();
  const runCallback = yield* FiberSet.runtimePromise(callbacks)();
  const log = (entry: Effect.Effect<void>) => {
    forkCallback(entry);
  };
  const flushPackageScanLog = bindPackageScanLogger(
    (message) => log(Effect.logInfo(message)),
    packageScanLog.in(hostState().directory("host", hostOwnership.serviceName, "log")),
  );
  yield* Effect.addFinalizer(() => Effect.promise(flushPackageScanLog));
  const journal = yield* ActionJournalService;
  const hostLog = yield* HostLogService;
  const marks = yield* HostDocumentMarks;
  const pictures = yield* PictureCaptureStore;
  const inputContext = yield* Effect.serviceOption(HostInputContext);
  const sourceRoot = hostOwnership.sourceRoot;
  // Host startup prepares this fixed machine-state directory before any harness can spawn.
  const worldRoot = hostState().agent;
  // Unbound is a working state (ADR 0037 rule 2): the host starts, and the feed says where it looked.
  const rootsOwner = acquireContentRoots();
  yield* Effect.addFinalizer(() => Effect.sync(rootsOwner.close));
  for (const line of homeLogLines(contentHomesFound())) yield* Effect.logInfo(line);
  let invalidateCatalog = () => {};
  const content = createContributionContent({
    worldRoot: stateScope(hostState(), hostState().agent),
    homeRoot: () => contentHomes().find((home) => home.tier === "user")?.root,
    pagesRoots: productPagesRoots,
    changed: () => invalidateCatalog(),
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
  // The user's own Codex MCP servers stay out of Pea threads: a project-level config in the agent's working directory.
  void userCodexMcpServers(userCodexConfigPath())
    .then((names) => writePeaCodexProjectConfig(worldRoot, names))
    .catch((error) =>
      log(Effect.logWarning(`Pea's Codex project config was not written: ${String(error)}`)),
    );
  const shellPath = () =>
    captureUserShellPath().then((captured) => {
      log(
        captured
          ? Effect.logInfo(`user shell PATH captured (${captured.split(";").length} entries)`)
          : Effect.logWarning(
              "user shell PATH not captured: harness children keep the host's PATH",
            ),
      );
      return captured;
    });
  // Every provider is probed once in the background; the list says `unknown` until then.
  const providers = createProviders({ shellPath, spawner: yield* Spawner });
  const receiptThreads = createThreadReceiptAdapter(telemetry, () => threads.receiptSnapshot());
  const threads = yield* makeHarnessThreads({
    admittedRoutes: () => routes.workspace.admittedRoutes(),
    runs,
    prepare: () => content.read(),
    providers,
    updatePending: update.automaticPending,
    root: stateScope(hostState(), hostState().harnessThreads),
    log: hostLog,
    worldRoot,
    // The same kernel the Pea MCP server declares, for the harness that cannot read it from there.
    developerInstructions: async () => peaAgentInstructions,
    mcpServer: (context) => peaMcpServer(sourceRoot, hostBaseUrl, context),
    receiptFact: receiptThreads.accept,
    // Cached bridge metadata only. Remembered labels/addresses never admit a native operation.
    observeDocument: (request) => {
      if (!bridge) return null;
      // This cached observation feeds synchronous thread bookkeeping. Drain the scoped
      // fiber inline so a large roster can yield without returning a partial snapshot.
      const fiber = forkCallback(bridge.list, { scheduler: new Scheduler.MixedScheduler("sync") });
      fiber.currentDispatcher.flush();
      const exit = fiber.pollUnsafe();
      if (!exit) {
        fiber.interruptUnsafe();
        throw new Error("Cached bridge directory suspended");
      }
      if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
      const matches = exit.value.flatMap(({ connected, sessionId, state }) =>
        connected && sessionId
          ? (state?.openDocuments ?? []).flatMap((doc) => {
              const address = addressSchema.safeParse(doc.address).data ?? null;
              return doc.key === request.key
                ? [
                    {
                      ref: { session: sessionId, openId: doc.openId },
                      address,
                      key: documentKeySchema.safeParse(doc.key).data ?? null,
                      name: doc.title,
                    },
                  ]
                : [];
            })
          : [],
      );
      return matches.length === 1 ? (matches[0] ?? null) : null;
    },
  });
  hostWork?.pointers?.bind(threads.pointers);
  const stopWorkContext = bridge?.subscribe(() => threads.refreshWorkContexts());
  const scheduler = createScheduledTasks({
    file: scheduledTasksKind.in(hostState().directory(hostOwnership.serviceName)),
    receipts: journal,
    evidence: (since, before) =>
      new Set(eligibleThreads(threads.historySnapshot(), since, before).map((t) => t.id)),
    launch: threads.launchScheduled,
  });
  const readHistory = threadHistory({
    snapshot: threads.historySnapshot,
    receipts: journal,
    threadJoin: (id) => journal.opaqueId("thread", id),
  });
  const tasks = {
    fetch: (request: Request) =>
      new URL(request.url).pathname === "/pe/thread-history"
        ? readHistory(request)
        : scheduler.fetch(request),
    close: scheduler.close,
    start: scheduler.start,
  };
  receiptThreads
    .hydrate()
    .catch((error: unknown) => console.warn("Receipt thread context failed to hydrate", error));
  const navigationSources: NavigationSources = {
    contexts: threads.workContexts,
    subscribe: (notify) => {
      const releaseThreads = threads.observe({ kind: "threads" }, () => notify());
      const releaseBridge = bridge?.subscribe(() => notify());
      return () => {
        releaseThreads?.();
        releaseBridge?.();
      };
    },
    threads: async () => {
      const response = await threads.fetch(
        new Request(peRouteUrl("threads.list", {}, hostBaseUrl)),
      );
      if (!response.ok) throw new Error(`Thread summaries unavailable (${response.status})`);
      return response.json();
    },
    documents: async () => {
      if (!bridge) throw new Error("No Revit bridge metadata is available");
      const sessions = await runCallback(bridge.list);
      return sessions.flatMap(({ connected, sessionId, state }) =>
        connected && sessionId
          ? (state?.openDocuments ?? []).map((document) => ({
              session: sessionId,
              openId: document.openId,
              address: document.address ?? null,
              key: documentKeySchema.safeParse(document.key).data ?? null,
              projectHome: document.projectHome ?? null,
            }))
          : [],
      );
    },
  };
  // Attention follows the host's inputs even when no presentation is mounted.
  const shell = openShellState();
  const inventoryInput: { current?: object; committed?: object } = {};
  let headInput = {};
  type Census = {
    inputs: Partial<ShellVector>;
    roster: object | undefined;
    heads: object;
    value: NonNullable<NoticeSources["machine"]>;
  };
  let committedMachine: Census | undefined;
  /** A finished census waiting for the feed's commit, which lands its frame with its rows. */
  let pendingMachine: Census | undefined;
  // A census still describes the shell when nothing it read moved since.
  const holds = (census: Census) =>
    shell.matches(census.inputs) &&
    census.roster === inventoryInput.current &&
    census.heads === headInput;
  const workInputs = () => {
    const current = shell.read();
    return { Inventory: current.Inventory.basis, Threads: current.Threads.basis };
  };
  const noticeCache: {
    receipts: Map<string, NoticeSources["receipts"][number]>;
    works?: { inputs: Partial<ShellVector>; value: NoticeSources["works"] };
  } = { receipts: new Map() };
  /** Pure: the notice rows from the host's own stores and the census they commit with. */
  const noticeDrafts = () => {
    const works = noticeCache.works;
    const pending = pendingMachine && holds(pendingMachine) ? pendingMachine : undefined;
    return noticeRows(
      {
        threads: threads.historySnapshot(),
        receipts: [...noticeCache.receipts.values()],
        works: works && shell.matches(works.inputs) ? works.value : [],
        machine:
          pending?.value ??
          (committedMachine &&
          shell.read().Machine.outcome.kind === "success" &&
          shell.matches(committedMachine.inputs)
            ? committedMachine.value
            : null),
        stored: storedNotices(hostState()),
        firmHomeUnavailable: contentRootsUnavailable(),
      },
      Date.now(),
    );
  };
  const notices = createNoticeFeed({
    build: () => ({ id: hostLog.last, rows: noticeDrafts() }),
    // The sole shell.project: one atomic commit of the rows and, after a census, its Machine frame.
    commit: ({ id, rows }) => {
      const census = pendingMachine && holds(pendingMachine) ? pendingMachine : undefined;
      pendingMachine = undefined;
      const committed = shell.project(
        threads.shellSnapshot(),
        [...rows],
        census && { kind: "success", value: discoveryMachine(census.value) },
      );
      if (census) committedMachine = census;
      return { id, rows: committed };
    },
    subscribe: (changed) => {
      const receipt = (r: Receipt) => {
        if (r.body.kind !== "action") return;
        noticeCache.receipts.set(r.body.value.id, { revision: r.revision, action: r.body.value });
        changed();
      };
      let work:
        | ReturnType<typeof settleOnce<Awaited<ReturnType<typeof readNavigation>>>>
        | undefined;
      let workDirty = false;
      const readWorks = () => {
        if (work) {
          workDirty = true;
          return;
        }
        const inputs = workInputs();
        const roster = inventoryInput.committed;
        const request = settleOnce(
          () => readNavigation(routes.workspace, navigationSources),
          30_000,
        );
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
          noticeCache.works =
            result.kind === "resolve" ? { inputs, value: result.value.works } : undefined;
          changed();
        });
      };
      const releases = [
        observeContentRoots(changed),
        journal.subscribe({ kinds: ["action"] }, receipt),
        threads.observe({ kind: "threads" }, changed) ?? (() => {}),
        threads.heads.subscribe(() => {
          headInput = {};
          changed();
        }),
        routes.workspace.subscribeUncaptured(readWorks),
        shell.subscribe(({ frames }) => {
          if (frames.some(({ domain }) => domain === "Inventory")) readWorks();
        }),
        // A refusal is posted by whichever store met the bad file, so the file is the event.
        () => unwatchFile(hostState().notices, changed),
      ];
      watchFile(hostState().notices, { interval: 2_000 }, changed);
      try {
        releases.push(hostMachineFace.observe(() => changed()));
      } catch {
        // The Machine owner is built after these routes; a follower before it sees no machine rows.
      }
      void journal
        .read({ kinds: ["action"] })
        .then((rows) => rows.forEach(receipt))
        .catch((error) => console.warn("Notice feed: receipts unread", error));
      return () => {
        work?.retire();
        work = undefined;
        releases.forEach((release) => release());
        noticeCache.receipts.clear();
      };
    },
  });
  // The owner itself is built by the caller's scope (`MachineOwner.layer`); routes reach it late-bound.
  const machineSpec = {
    sources: machineSources(journal, bridge, providers, update, share, threads.heads),
    options: {
      yearsState: hostState().directory("host", hostOwnership.serviceName),
      shellPublication: () => {
        const inputs = workInputs();
        const roster = inventoryInput.committed;
        const heads = headInput;
        return (value) => {
          if (!shell.matches(inputs) || roster !== inventoryInput.current || heads !== headInput)
            return;
          // The census commits nothing itself: the feed's one Machine trigger commits it with its rows.
          pendingMachine = { inputs: { Inventory: inputs.Inventory }, roster, heads, value };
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
      automaticUpdates:
        hostOwnership.lane === "installed" ? { peaActive: threads.active } : undefined,
    } satisfies MachineOptions,
  };
  const registrations = hostWork?.registrations ?? registrationsFactory({ hostBaseUrl });
  const catalog = createCapabilityCatalogSource({
    hostBaseUrl,
    registrations,
    // A catalog read used to start a census pass of its own (`session list --all` plus holdings per
    // session: 1 to 3 s here, far more with a big cloud model) although the poll already ran one.
    machine: () => machineForRead(hostMachineFace.current(), () => hostMachineFace.refresh()),
    content: async () => {
      return content.read();
    },
    pages: async (scope) =>
      content.pages(bridge ? (await runPods({}, targetHomes(bridge, scope))).pointer : undefined),
    admittedRoutes: () => hostWork?.workspace.admittedRoutes() ?? [],
  });
  invalidateCatalog = () => catalog.invalidate();
  const hostObserve = hostResourceObserver(
    bridge,
    () => journal,
    captures ? () => captures : undefined,
    hostBaseUrl,
    undefined,
    hostMachineFace,
  );
  const routes = createPeRoutes({
    shell,
    inputs: inputContext._tag === "Some" ? inputContext.value : undefined,
    workspace: hostWork?.workspace,
    registrations,
    ...(hostWork
      ? {}
      : { store: fileRouteDocumentStore(stateScope(hostState(), hostState().work)) }),
    heads: threads.heads,
    turnElementNames: (request) =>
      threads.readTurnElementNames(request, (operation, input, ref) => {
        if (!bridge) return Promise.reject(new Error("No Revit bridge is available"));
        return runCallback(
          bridge.invoke(operation, input, null, ref.session, ref.openId, undefined, {
            kind: "unkeyed",
          }),
        );
      }),
    navigation: navigationSources,
    capabilityCatalog: catalog,
    contributionRead: async (key, hash) => {
      await content.read();
      return content.member(key, hash);
    },
    // Thread Readings (the list, and one thread's log) are the thread store's, notices are the
    // notice projection's; the rest the host's.
    observeHostResource: (request, publish, after) =>
      threads.observe(request, publish, after) ??
      notices.observe(request, publish, after) ??
      observePageTarget(request, publish) ??
      hostObserve(request, publish, after),
    markReadings: markReadings(marks, (ref, key, at) =>
      ref
        ? runPods({}, Effect.provide(marks.readFrame(ref, key, at), runtime))
        : Promise.resolve(null),
    ),
    telemetry,
    log: hostLog,
    reportContext: threads.reportContext,
  });
  const fetchRoute = routes.fetch;
  routes.fetch = async (request, invocation) => {
    const declared = matchPeRoute(request.method, new URL(request.url).pathname);
    if (declared?.id === "notices.presence" && declared.params.caller !== undefined) {
      notices.beat(declared.params.caller, await request.json());
      return Response.json({ ok: true });
    }
    return fetchRoute(request, invocation);
  };
  const plugins = {
    close: async () => {
      stopWorkContext?.();
      await content.close();
      stopPackageDiscovery();
      bindPackageLifecycle(undefined);
    },
    fetch: createPluginsHandler(content),
  };
  return {
    providers,
    threads,
    routes,
    catalog,
    machineSpec,
    notices,
    plugins,
    tasks,
    shell,
    inventoryInput,
  };
}

/**
 * The host-owned `/pe/*` surface, built in the launch scope: the thread store is a service whose
 * scope stops every harness child, and the replay of the thread directories happens here.
 */
export const makeHostPeRoutes = Effect.fn("peRoutes.make")(hostPeRoutes);
