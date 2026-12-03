import type { ObservationFiles } from "@pe/host-internal/observation-files";
import { stateScope } from "@pe/host-contracts/service-identity";
import {
  acquireContentRoots,
  contentHomes,
  contentHomesFound,
  observeContentRoots,
} from "./content-roots.ts";
import { homeLogLines } from "@pe/host-contracts/product-paths";
import { targetHomeDocument, targetHomes } from "@pe/host-internal/target-homes";
import { CatalogCommand } from "@pe/host-internal/catalog-command-context";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import { nativeResponseSchema } from "@pe/host-contracts/decoders";
import { openShellState } from "./places.ts";
import type { AdmittedRoutes } from "@pe/agent-contracts";
import type { ShellVector } from "../../../packages/agent-contracts/src/shell-state.ts";
import { settleOnce } from "@pe/runtime/obligation";
import type { Receipt } from "@pe/agent-contracts";
import {
  readingKey,
  routeAddress,
  discoveryMachine,
  documentKeySchema,
  documentActTargetSchema,
} from "@pe/agent-contracts";

import { threadPresenceSchema, type ThreadPresence } from "@pe/host-contracts/pe-api";
import { matchPeRoute } from "@pe/mcps/product-catalog";
import { createCapabilityCatalogSource, createRouteRegistrations } from "@pe/mcps";
import { Effect, FiberSet } from "effect";
import { readBridge } from "./bridge.ts";
import { projectRevitCommandRows } from "./revit-command-rows.ts";
import { unwatchFile, watchFile } from "node:fs";
import { outwardSendsKind, readOutwardSends } from "@pe/host-contracts/outward-sends";
import { RevitBridge } from "@pe/host-internal/bridge";
import { PictureCaptureStore } from "./captures-route.ts";
import { HostDocumentMarks } from "./document-marks.ts";
import { runPods } from "./family-actions.ts";
import { ActionJournalService } from "./receipt-services.ts";
import { hostOwnership, hostState } from "./host-ownership.ts";
import { HostInputContext } from "./input-context.ts";
import { importShippedPods } from "./installed-pods.ts";
import type { MachineShareAdapter } from "./machine.ts";
import { hostMachineFace, type MachineOptions, machineSources } from "./machine.ts";

import { readWorkCensus, type NavigationSources } from "./navigation.ts";
import { buildRuns, chatReplies, type NoticeSources } from "./runs.ts";
import { bindPageCatalog } from "./pages-route.ts";
import { bindPackageLifecycle } from "./package-lifecycle.ts";
import { bindPackageScanLogger, packageScanLog } from "./packages.ts";
import { resolvePodActScript } from "./operation-script.ts";
import { productPagesRoots, scopedPageUrl } from "./page-libraries.ts";
import { createPluginsHandler } from "./plugins-handler.ts";
import { stopPackageDiscovery } from "./pod-capture.ts";
import { type ReceiptExporter } from "./receipt-export.ts";
import { hostResourceObserver, markReadings } from "./resource-adapters.ts";
import { fileRouteDocumentStore } from "./route-document-store.ts";
import { UpdateReader } from "./update-reader.ts";
import { makeInstalledUpdateReader } from "./update-route.ts";
import { createContributionContent, createPeRoutes, type HostWork } from "./pe-routes.ts";
import type { SessionEnginePort } from "./engine/background.ts";
import { observeEngine, readSessionPage } from "./engine/host.ts";
import { openThreadPointers } from "./thread-pointers.ts";
import { openThreadWork } from "./thread-work-context.ts";
import { readJournalTurnElementNames } from "./turn-element-names.ts";
import { resourceSnapshot } from "@pe/runtime/resource-stream";
import { threadHistory } from "./thread-history.ts";
import { exportThread } from "./thread-export.ts";
import { admitCrossing, callerThread, currentCaller } from "./control.ts";
import { InvalidRead } from "@pe/host-internal/read-errors";
import {
  isActiveRun,
  sessionLaneEngine,
  SessionRef,
  SendInput,
  type SessionRow,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import { DateTime, Schedule, Schema } from "effect";
import { AgentSettingsDoor } from "./engine/agent-settings.ts";
import { observePageCards } from "./page-cards.ts";

/** The exporter a route needs but its composition did not provide; reading it is a wiring fault. */
const missingTelemetry = (): ReceiptExporter => {
  throw Error("Receipt export is unavailable: provide ReceiptExport.");
};
function* hostPeRoutes(
  hostBaseUrl: string,
  bridge: RevitBridge["Service"] | undefined,
  registrationsFactory: typeof createRouteRegistrations = createRouteRegistrations,
  update: UpdateReader["Service"] = makeInstalledUpdateReader(),
  share?: MachineShareAdapter,
  hostWork?: HostWork,
  captures?: ObservationFiles,
  telemetry: ReceiptExporter = missingTelemetry(),
  engine?: SessionEnginePort,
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
  const pageCards = observePageCards(journal);
  const marks = yield* HostDocumentMarks;
  const pictures = yield* PictureCaptureStore;
  const inputContext = yield* Effect.serviceOption(HostInputContext);
  const agentSettings = yield* Effect.serviceOption(AgentSettingsDoor);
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
  let rows: readonly SessionRow[] = [];
  const pointers = openThreadPointers(hostState(), (id) => rows.some(({ ref }) => ref === id));
  const threadWork = openThreadWork(hostState(), admittedRoutes);
  hostWork?.pointers?.bind(pointers);
  let rosterReady = false;
  /** Chats whose view has been read once, or failed to; `viewsTried` latches once all have. */
  const tried = new Set<SessionRef>();
  let viewsTried = false;
  const roster = () => rows;
  const sessionViews = new Map<SessionRef, SessionView>();
  const version = new Map<SessionRef, number>();
  const pendingViews = new Map<SessionRef, { updatedAt: number }>();
  const viewBackoff = Schedule.exponential("100 millis");
  const peaSessions = hostWork?.peaSessions;
  peaSessions?.bind(() =>
    [...sessionViews.values()].map((view) => ({ view, stale: !version.has(view.ref) })),
  );
  const sessionUnavailable = () =>
    new InvalidRead({
      problem: "session.unavailable",
      status: 503,
      message: "Session engine is unavailable",
    });
  const readSession = (ref: SessionRef) =>
    runCallback(
      (engine?.readSession(ref) ?? Effect.fail(sessionUnavailable())).pipe(
        Effect.mapError((error) => (error instanceof InvalidRead ? error : sessionUnavailable())),
      ),
    );
  const readHistory = threadHistory({ roster, readSession, journal: telemetry.journal });
  const decodeSession = Schema.decodeUnknownSync(SessionRef);
  const threadRoutes = async (request: Request) => {
    const url = new URL(request.url);
    const route = matchPeRoute(request.method, url.pathname);
    const named = route?.params.id;
    const caller = currentCaller();
    const id = named === "self" ? callerThread(caller) : named;
    if (!id) return Response.json({ error: "A session is required" }, { status: 404 });
    if (route?.id === "thread.items") {
      const view = await readSession(decodeSession(id));
      return Response.json(await readSessionPage(view, url.searchParams.get("before"), journal));
    }
    if (route?.id === "thread.export")
      return exportThread(await readSession(decodeSession(id)), telemetry.journal);
    return new Response(null, { status: 404 });
  };
  const navigationSources: NavigationSources = {
    contexts: () =>
      [...roster()]
        .sort((a, b) => DateTime.toEpochMillis(b.updatedAt) - DateTime.toEpochMillis(a.updatedAt))
        .map(({ ref }) => ({ threadId: ref, context: threadWork.context(ref) })),
    subscribe: (notify) => {
      const releaseMetadata = threadWork.subscribe(notify);
      const releaseRoster = engine?.observeRoster(notify);
      const releaseBridge = bridge?.subscribe(notify);
      return () => {
        releaseMetadata();
        releaseRoster?.();
        releaseBridge?.();
      };
    },
    documents: async () => {
      if (!bridge) throw new Error("No Revit bridge metadata is available");
      const sessions = await runCallback(bridge.list);
      return sessions.flatMap(({ connected, sessionId, state }) =>
        connected && sessionId
          ? (state?.openDocuments ?? []).flatMap((document) => {
              // A roster row without its key names no document a Work or a read can go by.
              const key = documentKeySchema.safeParse(document.key).data;
              return key
                ? [
                    {
                      key,
                      session: sessionId,
                      fence: document.fence ?? null,
                      address: document.address ?? null,
                      projectHome: document.projectHome ?? null,
                    },
                  ]
                : [];
            })
          : [],
      );
    },
  };
  const shell = openShellState(hostState(), admittedRoutes, true);
  const inventoryInput: { current?: object; committed?: object } = {};
  type Census = {
    inputs: Partial<ShellVector>;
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
    const snapshot = roster();
    const census = pendingMachine && holds(pendingMachine) ? pendingMachine : undefined;
    pendingMachine = undefined;
    const work = works && shell.matches(works.inputs) ? works.value : undefined;
    const rows = buildRuns(
      {
        threads: snapshot,
        views: sessionViews,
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
      directory: snapshot.slice(0, 200).map((row) => ({
        id: row.ref,
        route: "chat",
        label: row.title.slice(0, 300),
        context: "",
        state: row.phase,
        revision: 0,
        url: routeAddress("chat").link({}, { thread: row.ref }),
        reason: null,
      })),
      delivery: {
        tray: [...beats.values()].some((beat) => beat.thread === null),
        looking: [...new Set([...beats.values()].flatMap((beat) => beat.thread ?? []))].sort(),
      },
      Work: work
        ? { kind: "success", value: work }
        : { kind: "failure", error: "Work census is awaiting current sources" },
      Machine: census && { kind: "success", value: discoveryMachine(census.value) },
      // Only a roster the engine actually gave, once every chat in it had its view read once (or
      // failed), so the first reply reading a surface takes as its baseline is complete.
      ...((viewsTried ||= rosterReady && snapshot.every(({ ref }) => tried.has(ref)))
        ? { chats: chatReplies(snapshot, sessionViews) }
        : {}),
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
        journal.subscribe({ kinds: ["action"] }, receipt),
        engine?.observeRoster((result) => {
          rosterReady = !("error" in result);
          if ("error" in result) {
            pendingViews.clear();
            if (version.size) {
              version.clear();
              peaSessions?.changed();
            }
            changed();
            return;
          }
          rows = result;
          for (const row of rows) {
            const updatedAt = DateTime.toEpochMillis(row.updatedAt);
            if (
              version.get(row.ref) === updatedAt ||
              pendingViews.get(row.ref)?.updatedAt === updatedAt
            )
              continue;
            const pending = { updatedAt };
            pendingViews.set(row.ref, pending);
            const current = () => pendingViews.get(row.ref) === pending;
            forkCallback(
              engine.readSession(row.ref).pipe(
                Effect.tapError(() =>
                  Effect.sync(() => {
                    if (current() && version.delete(row.ref)) peaSessions?.changed();
                  }),
                ),
                Effect.retry({ schedule: viewBackoff, times: 3, while: current }),
                Effect.tap((view) =>
                  Effect.sync(() => {
                    if (!current()) return;
                    const previous = sessionViews.get(row.ref);
                    const wasStale = !version.has(row.ref);
                    version.set(row.ref, updatedAt);
                    sessionViews.set(row.ref, view);
                    if (
                      wasStale ||
                      previous?.title !== view.title ||
                      JSON.stringify(previous?.runs) !== JSON.stringify(view.runs)
                    )
                      peaSessions?.changed();
                    changed();
                  }),
                ),
                Effect.catch((error) => Effect.logWarning("Session view unavailable", error)),
                Effect.ensuring(
                  Effect.sync(() => {
                    if (current()) pendingViews.delete(row.ref);
                    tried.add(row.ref);
                    changed();
                  }),
                ),
              ),
            );
          }
          changed();
        }) ?? (() => {}),
        routes.workspace.subscribeUncaptured(readWorks),
        // Keep the Machine owner observing its inputs even when no surface is mounted.
        hostMachineFace.observe(() => {}),
        shell.subscribe(({ frames }) => {
          if (frames.some(({ domain }) => domain === "Inventory")) readWorks();
        }),
        () => unwatchFile(outwardSendsKind.in(hostState()).path, changed),
      ];
      watchFile(outwardSendsKind.in(hostState()).path, { interval: 2_000 }, changed);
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
        pendingViews.clear();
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
    sources: machineSources(journal, bridge, update, share),
    options: {
      yearsState: hostState().directory("host", hostOwnership.serviceName),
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
      automaticUpdates:
        hostOwnership.lane === "installed"
          ? { peaActive: () => !rosterReady || roster().some(({ phase }) => isActiveRun(phase)) }
          : undefined,
    } satisfies MachineOptions,
  };
  const registrations = hostWork?.registrations ?? registrationsFactory({ hostBaseUrl });
  const catalogDocument = (scope: HostSessionScope) =>
    runCallback(
      targetHomeDocument(
        {
          list: (bridge?.list ?? Effect.succeed([])).pipe(
            Effect.map((sessions) =>
              sessions.filter((session) => {
                const sdk = scope.session;
                return (
                  !sdk ||
                  ("id" in sdk
                    ? sdk.id === session.sdkSessionId
                    : "pid" in sdk
                      ? sdk.pid === session.processId
                      : sdk.session === session.sdkSessionId &&
                        sdk.processIncarnation.pid === session.processId &&
                        sdk.processIncarnation.startedAt === session.processStartUtcUnixMs)
                );
              }),
            ),
          ),
        },
        scope,
      ),
    );
  const scopedBinding = async (scope: HostSessionScope) => {
    const selected = await catalogDocument(scope);
    return (
      selected && {
        pointer: selected.document.projectHome ?? null,
        bridgeSessionId: selected.sessionId,
      }
    );
  };
  const scopedPointer = async (scope: HostSessionScope) => (await scopedBinding(scope))?.pointer;
  const scopedPages = async (scope: HostSessionScope, pointer?: string | null, fresh = false) => {
    const pages = await content.pages(pointer, fresh);
    return pointer
      ? {
          ...pages,
          rows: pages.rows.map((page) =>
            "image" in page.icon
              ? { ...page, icon: { image: scopedPageUrl(page.icon.image, scope.documentKey) } }
              : page,
          ),
        }
      : pages;
  };
  const revitCommands = async (scope: HostSessionScope) => {
    if (!bridge) throw Error("Revit is disconnected.");
    const selected = await catalogDocument(scope);
    if (!selected) throw Error("No active Revit document is available.");
    const { document, sessionId } = selected;
    const unavailable = (reason: string) => ({
      bridgeSessionId: sessionId,
      rows: [],
      status: { state: "unknown" as const, reason },
    });
    const act = document.isActive
      ? documentActTargetSchema.safeParse({ key: document.key, fence: document.fence }).data
      : undefined;
    if (!act) return unavailable("No active Revit document is available.");
    const opening = { ...act, session: sessionId };
    const operation = "revit.read.commands.list";
    try {
      const data = await runCallback(
        readBridge(bridge, opening, operation, {}).pipe(
          Effect.provideService(CatalogCommand, "route:capabilities.find"),
          Effect.map((value) => nativeResponseSchema(operation).parse(value)),
        ),
      );
      return projectRevitCommandRows(data, sessionId);
    } catch (error) {
      return unavailable(error instanceof Error ? error.message : String(error));
    }
  };
  const catalog = createCapabilityCatalogSource({
    hostBaseUrl,
    registrations,
    revitCommands,
    // A catalog read used to start a census pass of its own (`session list --all` plus holdings per
    // session: 1 to 3 s here, far more with a big cloud model) although the poll already ran one.
    machine: () => hostMachineFace.current(),
    content: async () => {
      return content.read();
    },
    pageScope: scopedBinding,
    pages: scopedPages,
    admittedRoutes: () => hostWork?.workspace.admittedRoutes() ?? [],
  });
  contributionChanged = () => {
    contributionPublication = catalog.changed({ kind: "content" });
  };
  // A Page's own event stream carries its document's catalog changes (pe.followCatalog).
  bindPageCatalog(catalog.observe);
  if (bridge)
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        bridge.subscribe((event) => {
          const { kind, sessionId } = event;
          if (kind === "connected" || kind === "disconnected") {
            void catalog.changed({ kind, sessionId });
          } else if (kind === "state-sync") {
            const documentKeys = [
              ...(event.openedDocuments ?? []),
              ...(event.closedDocuments ?? []),
              ...(event.changedDocuments ?? []),
            ];
            if (documentKeys.length || event.docChanged)
              void catalog.changed({
                kind: "documents",
                sessionId,
                documentKeys: documentKeys.length ? documentKeys : undefined,
              });
          } else if (kind === "event" && event.eventName === "document-changed") {
            void catalog.changed({
              kind: "edits",
              sessionId,
              documentKeys: event.changedDocuments ?? event.documents,
            });
          }
        }),
      ),
      (unsubscribe) => Effect.sync(unsubscribe),
    );
  const hostObserve = hostResourceObserver(
    bridge,
    () => journal,
    captures ? () => captures : undefined,
    hostBaseUrl,
    undefined,
    hostMachineFace,
    undefined,
    catalog.observe,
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
    turnElementNames: (request) =>
      readJournalTurnElementNames(journal, request, (operation, input, ref) => {
        if (!bridge) return Promise.reject(new Error("No Revit bridge is available"));
        return runCallback(
          bridge.invoke(
            operation,
            input,
            null,
            undefined,
            { kind: "key", key: ref.key, fence: ref.fence },
            undefined,
          ),
        );
      }),
    navigation: navigationSources,
    capabilityCatalog: catalog,
    podIconPackages: async (scope) => content.scopedPackages(await scopedPointer(scope)),
    revitCommandIcon: catalog.revitCommandIcon,
    capabilityAct: {
      hostBaseUrl,
      pages: async (scope) => {
        const pointer = scope.documentKey ? await scopedPointer(scope) : null;
        return pointer === undefined ? [] : (await scopedPages(scope, pointer, true)).rows;
      },
      postRevit: async (id, target, commandId, caller, parent) => {
        const row = await journal.invoke(
          { id, key: "revit.apply.command.execute", target, input: { commandId } },
          { caller, parent, basis: null },
          () => admitCrossing(caller, target, "/pe/do"),
        );
        return row.state === "running" ? journal.wait(id) : row;
      },
      script: async (key, scope, page) => {
        const pointer = bridge
          ? (await runPods({}, targetHomes(bridge, scope))).pointer
          : undefined;
        return resolvePodActScript(key, page, pointer);
      },
    },
    // Bytes, not a list: a member read waits for any rebuild a change signal started.
    contributionRead: async (key, hash) => {
      await content.settled();
      return content.member(key, hash);
    },
    observeHostResource: (request, publish, after) =>
      observeEngine(engine, request, publish, pageCards) ??
      (request.kind === "thread-pointers"
        ? pointers.observe(request.thread, (value) =>
            publish(resourceSnapshot(readingKey(request), value)),
          )
        : undefined) ??
      hostObserve(request, publish, after),
    markReadings: markReadings(marks, (ref, key, at) =>
      ref
        ? runPods({}, Effect.provide(marks.readFrame(ref, key, at), runtime))
        : Promise.resolve(null),
    ),
    telemetry,
    navigationLog: (receipt, join) =>
      log(Effect.logInfo("Place navigation", { ...receipt, ...join })),
    reportContext: (thread) => {
      const view = sessionViews.get(decodeSession(thread));
      const provider = view ? sessionLaneEngine(view.model.lane) : undefined;
      return view && provider
        ? {
            turnId:
              view.runs.findLast(({ phase }) => ["starting", "running", "waiting"].includes(phase))
                ?.ref.turn ?? null,
            provider,
            model: view.model.model,
          }
        : null;
    },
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
      await content.close();
      stopPackageDiscovery();
      bindPackageLifecycle(undefined);
    },
    fetch: createPluginsHandler(content, () => contributionPublication),
  };
  return {
    send: (owner: SessionEnginePort, input: typeof SendInput.Type) =>
      owner.handle.send(input).pipe(
        Effect.tap((result) => {
          const { workLinks } = input.context;
          if (!result.ok || !workLinks?.length) return Effect.void;
          return (bridge?.list ?? Effect.succeed([])).pipe(
            Effect.flatMap((sessions) =>
              Effect.try(() => {
                const documents = sessions.flatMap(({ connected, state }) =>
                  connected ? (state?.openDocuments ?? []) : [],
                );
                return threadWork.remember(result.value.session, workLinks, (key) => {
                  const titles = new Set(
                    documents.filter((doc) => doc.key === key).map(({ title }) => title),
                  );
                  return titles.size === 1 ? [...titles][0] : undefined;
                });
              }),
            ),
            Effect.flatMap((kept) =>
              kept === "over-limit"
                ? Effect.logWarning(
                    "Thread Work link not kept: the saved links file is at its 16 MiB limit",
                  )
                : Effect.void,
            ),
            Effect.catch((error) => Effect.logWarning("Thread Work link could not be kept", error)),
          );
        }),
      ),
    threadRoutes,
    threadHistory: readHistory,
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
 * The host-owned `/pe/*` surface, built in the launch scope over T3 and Pe-owned metadata.
 */
export const makeHostPeRoutes = Effect.fn("peRoutes.make")(hostPeRoutes);
