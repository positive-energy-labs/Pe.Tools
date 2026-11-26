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

import { threadPresenceSchema, type ThreadPresence } from "@pe/host-contracts/pe-api";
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

import { readWorkCensus, threadDirectory, type NavigationSources } from "./navigation.ts";
import { buildRuns, type NoticeSources } from "./runs.ts";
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
import { openEngine } from "./engine/engine.ts";
import { observeEngine } from "./engine/host.ts";
import { resolveKey } from "@pe/host-contracts/shared-keys";
import { join } from "node:path";
import { AgentSettingsDoor, makeAgentSettingsDoor } from "./engine/agent-settings.ts";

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
  agentEngine?: "t3",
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
  const agentSettings = yield* Effect.serviceOption(AgentSettingsDoor);
  const sourceRoot = hostOwnership.sourceRoot;
  // Host startup prepares this fixed machine-state directory before any harness can spawn.
  const worldRoot = hostState().agent;
  const engine = yield* Effect.gen(function* () {
    if (agentEngine !== "t3") return;
    const machine = hostState();
    const openai = resolveKey(undefined, "openai.api-key", machine);
    const anthropic = resolveKey(undefined, "anthropic.api-key", machine);
    return yield* openEngine({
      baseDir: join(machine.state, "t3"),
      workspaceRoot: worldRoot,
      env: {
        ...("value" in openai ? { OPENAI_API_KEY: openai.value } : {}),
        ...("value" in anthropic ? { ANTHROPIC_API_KEY: anthropic.value } : {}),
      },
    });
  });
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
  /** A finished census awaiting the commit that lands its frame with its rows. */
  let pendingMachine: Census | undefined;
  // A census still describes the shell when nothing it read moved since.
  const holds = (census: Census) =>
    shell.matches(census.inputs) &&
    census.roster === inventoryInput.current &&
    census.heads === headInput;
  const censusInputs = () => {
    const current = shell.read();
    return { Inventory: current.Inventory.basis, Threads: current.Threads.basis };
  };
  const receipts = new Map<string, NoticeSources["receipts"][number]>();
  let works:
    | {
        inputs: Partial<ShellVector>;
        value: Awaited<ReturnType<typeof readWorkCensus>> & { observedAt: string };
      }
    | undefined;
  const beats = new Map<string, ThreadPresence & { at: number }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let following = false;

  function commitRegister() {
    const now = Date.now();
    for (const [caller, beat] of beats) if (now - beat.at >= 10_000) beats.delete(caller);
    const snapshot = threads.historySnapshot();
    const census = pendingMachine && holds(pendingMachine) ? pendingMachine : undefined;
    pendingMachine = undefined;
    const work = works && shell.matches(works.inputs) ? works.value : undefined;
    const rows = buildRuns(
      {
        threads: snapshot,
        receipts: [...receipts.values()],
        works: work?.works ?? [],
        machine:
          census?.value ??
          (committedMachine &&
          holds(committedMachine) &&
          shell.read().Machine.outcome.kind === "success"
            ? committedMachine.value
            : null),
        stored: storedNotices(hostState()),
        firmHomeUnavailable: contentRootsUnavailable(),
      },
      now,
    );
    shell.project(threads.shellSnapshot(), {
      rows,
      directory: threadDirectory(snapshot),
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

  function changed() {
    if (!following) return;
    timer ??= setTimeout(() => {
      timer = undefined;
      commitRegister();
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
        journal.subscribe({ kinds: ["action"] }, receipt),
        threads.observe({ kind: "threads" }, changed) ?? (() => {}),
        threads.heads.subscribe(() => {
          headInput = {};
          changed();
        }),
        routes.workspace.subscribeUncaptured(readWorks),
        // Keep the Machine owner observing its inputs even when no surface is mounted.
        hostMachineFace.observe(() => {}),
        shell.subscribe(({ frames }) => {
          if (frames.some(({ domain }) => domain === "Inventory")) readWorks();
        }),
        // A refusal is posted by whichever store met the bad file, so the file is the event.
        () => unwatchFile(hostState().notices, changed),
      ];
      watchFile(hostState().notices, { interval: 2_000 }, changed);
      void journal
        .read({ kinds: ["action"] })
        .then((rows) => rows.forEach(receipt))
        .catch((error) => console.warn("Register: receipts unread", error));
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
    sources: machineSources(journal, bridge, providers, update, share, threads.heads),
    options: {
      yearsState: hostState().directory("host", hostOwnership.serviceName),
      shellPublication: () => {
        const inputs = censusInputs();
        const roster = inventoryInput.committed;
        const heads = headInput;
        return (value) => {
          if (!shell.matches(inputs) || roster !== inventoryInput.current || heads !== headInput)
            return;
          // The Register publisher commits Machine and its rows together.
          pendingMachine = { inputs: { Inventory: inputs.Inventory }, roster, heads, value };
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
    agentSettings: agentSettings._tag === "Some" ? agentSettings.value : undefined,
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
    observeHostResource: (request, publish, after) =>
      observeEngine(engine, request, publish) ??
      threads.observe(request, publish, after) ??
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
      const presence = threadPresenceSchema.safeParse(await request.json().catch(() => null));
      if (!presence.success) return Response.json({ error: "Invalid presence" }, { status: 400 });
      register.beat(declared.params.caller, presence.data);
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
    engine,
    threads,
    routes,
    catalog,
    machineSpec,
    register,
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
