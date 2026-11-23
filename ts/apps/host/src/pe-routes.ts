import type { ObservationFiles } from "@pe/host-internal/observation-files";
import { resourceReadingSchema } from "@pe/mcps/product-contracts";
import { stateScope } from "@pe/host-contracts/service-identity";
import {
  acquireContentRoots,
  contentRootsReady,
  contentHomes,
  contentHomesFound,
  contentRootsUnavailable,
  observeContentRoots,
  ContentHomeUnavailable,
  homesStatus,
  writeHomesConfig,
} from "./content-roots.ts";
import { homeLogLines } from "@pe/host-contracts/product-paths";
import { documentHomes } from "./bridge.ts";
import { openShellState } from "./places.ts";
import type { ShellState } from "./shell-state.ts";
import { shellRoster } from "./session-inventory.ts";
import type {
  ShellDomain,
  ShellVector,
} from "../../../packages/agent-contracts/src/shell-state.ts";
import { settleOnce } from "@pe/runtime/obligation";
import { workKeySchema as mountedWorkKeySchema } from "@pe/agent-contracts";
import type { DocumentRef, Receipt } from "@pe/agent-contracts";
import { sdkSessionSelectionSchema } from "@pe/agent-contracts";
import {
  addressSchema,
  discoveryMachine,
  sameAddress,
  bindWork,
  documentRefSchema,
  documentRows,
  routeViewAckSchema,
  routeViewOpenSchema,
  routeViewSetSchema,
  routeViewSchema,
  readingKey,
  recentRows,
  contributionKey,
  isCanonicalSlug,
  parseContributionKey,
  packageProjectionSchema,
  capabilityKindSchema,
  capabilityNeedsSchema,
  findCapabilities,
  hostAuthoredRefusal,
  type Capability,
  type CapabilityCatalog,
  type WorkKey,
  type TurnElementNamesRequest,
  type TurnElementNamesObservation,
  type Caller,
  HOST_LOG_PAGE_MAX,
} from "@pe/agent-contracts";
import { receiptQuerySchema } from "@pe/agent-contracts";

import { httpRoutes as peRoutes, peRouteUrl } from "@pe/agent-contracts/pe-api";
import { servePeRoute, matchPeRoute } from "@pe/mcps/product-catalog";
import { hostDescriptor } from "@pe/host-contracts/host-descriptor";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import { normalizePeError } from "@pe/host-contracts/pe-api";
import type { RequestIdentity as RequestIdentityKey } from "@pe/host-internal/request-contracts";
import {
  createCapabilityCatalogSource,
  createRouteRegistrations,
  publishPeaSkills,
  peaAgentInstructions,
} from "@pe/mcps";
import {
  observeResources,
  OwnerReads,
  resourceSnapshot,
  resourceResponse,
  updateResourceSubscriptions,
  RouteViewStore,
  RouteWorkspace,
  type ResourceObserver,
  type RouteDocumentStore,
  type RouteWorkspaceRegistration,
  type ThreadHeadSource,
} from "@pe/runtime";
import { Context, Effect, Layer, Option, PubSub, Stream } from "effect";
import {
  HttpEffect,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { createHash } from "node:crypto";
import { scriptSourceRevision } from "@pe/host-contracts/script-revision";
import { unwatchFile, watchFile } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { notices as storedNotices } from "@pe/host-contracts/kinds";
import { z } from "zod";
import type { CapabilityContent } from "../../../packages/mcps/src/pea/capabilities.ts";
import { skillSnapshot } from "../../../packages/mcps/src/pea/skill-publication.ts";
import { alignBootstrap } from "./bootstrap.ts";
import { RevitBridge } from "@pe/host-internal/bridge";
import { PictureCaptureStore } from "./captures-route.ts";
import {
  bindControl,
  callerThread,
  currentCaller,
  refusalHeaders,
  workAuthorOf,
  threadHead,
} from "./control.ts";
import { HostDocumentMarks } from "./document-marks.ts";
import { runPods } from "./family-actions.ts";
import { familySpecAsset } from "./family-spec.ts";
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
import { resolveHostVersion } from "./host-lifecycle.ts";
import type { HostLog } from "./host-log.ts";
import { hostOwnership, hostState } from "./host-ownership.ts";
import { httpProblems, isDoorFailure } from "./http-problems.ts";
import { HostInputContext } from "./input-context.ts";
import { importShippedPods } from "./installed-pods.ts";
import type { MachineShareAdapter } from "./machine.ts";
import {
  MachineOwner,
  hostMachineFace,
  machineForRead,
  type MachineOptions,
  machineAcquisition,
  machineSessionAcquisition,
  machineSources,
} from "./machine.ts";

import { InvalidRead } from "@pe/host-internal/read-errors";
import {
  readNavigation,
  readThreadWork,
  resumeWork,
  type NavigationSources,
} from "./navigation.ts";
import { createNoticeFeed, noticeRows, type NoticeSources } from "./notice-feed.ts";
import type { ActionJournal } from "./action-journal.ts";
import { hostTimeline, timelineReceipts } from "./reads/work-timeline.ts";
import type { TimelineReceipts } from "@pe/runtime";
import { observePageTarget } from "./pages-route.ts";
import {
  activePackages,
  createPackageLifecycle,
  bindPackageLifecycle,
} from "./package-lifecycle.ts";
import {
  captureDirectory,
  capturePackage,
  bindPackageScanLogger,
  packageScanLog,
  listPackages,
  type AdmittedPackage,
} from "./packages.ts";
import {
  pageDescriptors,
  pageFolderCollisions,
  productPagesRoots,
  scratchPageDescriptors,
  type PageDescriptor,
} from "./page-libraries.ts";
import { createPluginsHandler } from "./plugins-handler.ts";
import {
  PackageDiscoveryExceeded,
  requirePackageAvailable,
  stopPackageDiscovery,
} from "./pod-capture.ts";
import { userRoot } from "@pe/host-contracts/product-paths";
import { graphRouteIds } from "./reads/routes.ts";
import {
  ReceiptExport,
  createThreadReceiptAdapter,
  type AgentReportContext,
  type ReceiptExporter,
} from "./receipt-export.ts";
import { hostResourceObserver, markReadings } from "./resource-adapters.ts";
import { bindRevoke } from "./revoke.ts";
import { fileRouteDocumentStore } from "./route-document-store.ts";
import { RunRegistry } from "./run-registry.ts";
import { createScheduledTasks, scheduledTasksKind } from "./scheduled-tasks.ts";
import { readSessionScope } from "./sdk-session.ts";
import type { DocumentRow } from "./session-inventory.ts";
import { CaptureStore } from "./observation-store.ts";
import { eligibleThreads, threadHistory } from "./thread-history.ts";
import { UpdateReader } from "./update-reader.ts";
import { makeInstalledUpdateReader } from "./update-route.ts";
export { fileRouteDocumentStore } from "./route-document-store.ts";

export interface HostWork {
  workspace: RouteWorkspace;
  registrations: readonly RouteWorkspaceRegistration[];
  /** Bound here to the thread service so the call route dispatches pointers into thread meta. */
  pointers?: ReturnType<typeof import("./thread-pointers.ts").threadPointerPort>;
}

export interface PeRoutesOptions {
  shell?: ShellState;
  inputs?: HostInputContext["Service"];
  /** The receipt owner for a confirmed document-reader send. */
  journal?: ActionJournal;
  /** The Timeline's receipts, when they do not come from `journal` (a host whose journal is reopened). */
  timelineReceipts?: TimelineReceipts;
  workspace?: RouteWorkspace;
  registrations: readonly RouteWorkspaceRegistration[];
  store?: RouteDocumentStore;
  heads?: ThreadHeadSource;
  navigation?: NavigationSources;
  turnElementNames?: (request: TurnElementNamesRequest) => Promise<TurnElementNamesObservation>;
  capabilityCatalog?: { read(scope?: HostSessionScope): Promise<CapabilityCatalog> };
  contributionRead?: (key: string, sha256?: string) => unknown;
  observeHostResource?: ResourceObserver;
  /** Wraps every served Reading, Work included, e.g. with the host's document change mark. */
  markReadings?: (observe: ResourceObserver) => ResourceObserver;
  telemetry?: ReceiptExporter;
  /** The running turn and harness behind a thread, for an agent report's stamps. */
  reportContext?: (thread: string) => AgentReportContext | null;
  /** The log from the composing HostLogService. */
  log?: HostLog;
  readGraph?: (request: unknown) => Promise<unknown>;
}
export interface PeRouteInvocation {
  readonly readGraph?: (request: unknown) => Promise<unknown>;
  readonly document?: (ref: DocumentRef) => Promise<DocumentRow>;
  readonly observe?: ResourceObserver;
  readonly closeResources?: () => void;
  readonly resourceOwner?: string | null;
  readonly work?: import("@pe/runtime").WorkReadContext;
  readonly finish?: (result: { response: Response } | { error: unknown }) => Promise<void>;
}
export type PeInvocationFactory = (
  context: Context.Context<RequestIdentityKey>,
  request: Request,
  fallback: ResourceObserver,
) => Promise<PeRouteInvocation>;

const feedbackSchema = peRoutes["feedback.submit"].body;
const diagnosticsSchema = peRoutes["diagnostics.submit"].body;
const agentFeedbackSchema = peRoutes["agent-feedback.submit"].body;
const applyBody = peRoutes["work.apply"].body;
const historyBody = peRoutes["work.history"].body;

const json = (value: unknown, status = 200) => Response.json(value, { status });
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const historicalPeRefusal = (
  inputs: HostInputContext["Service"] | undefined,
  method: string,
  id: string,
) => {
  if (inputs?.lane.kind !== "recording") return null;
  if (
    ![
      ...graphRouteIds,
      "work.get",
      "work.list",
      "resources.stream",
      "resources.subscriptions",
      "features.get",
    ].includes(id)
  )
    return method === "GET"
      ? new InvalidRead({
          message: "Recording does not cover this route owner",
          status: 409,
          problem: "recording.coverage",
        })
      : inputs.check({ kind: "work", verb: "edit" });
  const needs = id.startsWith("work.") ? ["work" as const] : [];
  for (const input of needs) {
    const refusal = inputs.check({ kind: "input", input });
    if (refusal) return refusal;
  }
  return null;
};

/** The route-document, Reading, capability and Families-view surface, host-owned. */
export function createPeRoutes(options: PeRoutesOptions) {
  const shell = options.shell;
  if (!options.workspace && !options.store)
    throw Error("Pe routes require their canonical workspace or live store");
  const work =
    options.workspace ??
    new RouteWorkspace({
      registrations: options.registrations,
      store: options.store!,
      publicationAuthor: () => workAuthorOf(currentCaller()),
    });
  async function routeWorkKey(
    url: URL,
    route: string,
    shape: "read" | "write",
    caller: Caller,
    lookup?: PeRouteInvocation["document"],
  ) {
    const scope = workKey(url, route, shape);
    if (scope instanceof Response || scope.binding === "workspace" || scope.binding === "host")
      return scope;
    const shared = caller.kind === "human" || caller.kind === "pea" || caller.kind === "anonymous";
    // Saved Addresses remain usable offline. An explicit open/from claim must match real inventory.
    if (shared && scope.binding === "address" && !scope.from) return scope;
    const exact =
      scope.binding === "open" ? scope.open : scope.binding === "address" ? scope.from : undefined;
    if (shared && exact && lookup) {
      const row = await lookup(exact);
      if (
        row.session !== exact.session ||
        row.openId !== exact.openId ||
        (scope.binding === "address" &&
          (row.address === null || !sameAddress(scope.target, row.address)))
      )
        return json(
          { ok: false, error: "Route Work target Address does not match its exact open document." },
          403,
        );
      return bindWork(route, row.address, undefined, exact);
    }
    const refused = (error: string) => json({ ok: false, error, hint: error }, 403);
    const thread = callerThread(caller);
    if (!shared && !thread)
      return refused("Document-owned route Work requires this caller's thread targets.");
    let documents;
    try {
      const entries = z.array(z.unknown()).parse(await options.navigation?.documents());
      documents = entries.flatMap((entry) => {
        const ref = documentRefSchema.strip().safeParse(entry);
        if (!ref.success) return [];
        // An unsaved/foreign relative path has no Address, but keeps its exact open identity.
        const address = addressSchema.safeParse((entry as { address?: unknown }).address);
        return [{ ...ref.data, address: address.success ? address.data : null }];
      });
    } catch {
      return refused("Current document bindings are unavailable; retained Work has not changed.");
    }
    const head = thread ? threadHead(thread) : null;
    const targeted = (doc: (typeof documents)[number]) =>
      shared ||
      head?.targets.some(({ request }) =>
        request.kind === "open"
          ? request.ref.session === doc.session && request.ref.openId === doc.openId
          : request.session === doc.session &&
            doc.address !== null &&
            sameAddress(request.address, doc.address),
      );
    const ref = scope.binding === "open" ? scope.open : scope.from;
    const matching = documents.filter((doc) =>
      ref
        ? doc.session === ref.session && doc.openId === ref.openId
        : scope.binding === "address" &&
          doc.address !== null &&
          sameAddress(scope.target, doc.address) &&
          targeted(doc),
    );
    // Retained Work makes no native freshness claim. A closed lifetime keeps its authored key.
    if (shared && matching.length === 0) return scope;
    if (matching.length !== 1)
      return refused(
        "Route Work target is closed or ambiguous; name an exact current open document.",
      );
    const doc = matching[0]!;
    if (
      scope.binding === "address" &&
      (doc.address === null || !sameAddress(scope.target, doc.address))
    )
      return refused("Route Work target Address does not match its exact open document.");
    if (!targeted(doc))
      return refused(
        "Route Work target must be one of this thread's documents, even under Full. Retained Work has not changed.",
      );
    // Identity and revision checks govern shared Work; thread targets only constrain trust adapters.
    return bindWork(route, doc.address, undefined, { session: doc.session, openId: doc.openId });
  }
  const views = new RouteViewStore(() => work.admittedRoutes());
  const workReads = new OwnerReads();
  const resources = observeResources(work, options.heads, (request, publish, after) => {
    if (request.kind === "shell" && shell)
      return shell.subscribe((value) =>
        publish({ kind: "snapshot", key: readingKey(request), value }),
      );
    const domain: ShellDomain | undefined =
      request.kind === "machine" ? "Machine" : request.kind === "threads" ? "Threads" : undefined;
    if (shell && domain)
      return shell.subscribe(({ frames }) => {
        const frame = frames.find((entry) => entry.domain === domain);
        if (!frame) return;
        const result = frame.outcome;
        const key = readingKey(request);
        if (result.kind === "failure")
          return publish({ kind: "failure", key, error: result.error });
        const value = result.value;
        const payload =
          domain === "Threads" && typeof value === "object" && value !== null && "heads" in value
            ? value.heads
            : value;
        publish({ kind: "snapshot", key, value: payload });
      });
    if (request.kind !== "thread-work")
      return options.observeHostResource?.(request, publish, after) ?? (() => {});
    const key = readingKey(request);
    return workReads.observe(
      key,
      () => readThreadWork(work, options.navigation),
      (notify) => {
        const releaseWork = work.subscribeUncaptured(() => notify());
        const releaseContext = options.navigation?.subscribe?.(notify);
        // A read that discards a Work record changes this census and raises no workspace event.
        // Every discard posts to the notice file, so the file is the event, as for the notice feed.
        const discarded = () => notify();
        watchFile(hostState().notices, { interval: 2_000 }, discarded);
        return () => {
          releaseWork();
          releaseContext?.();
          unwatchFile(hostState().notices, discarded);
        };
      },
      (result) => publish(resourceSnapshot(key, result)),
    );
  });
  const observeBase = options.markReadings ? options.markReadings(resources) : resources;
  const observe: ResourceObserver = (request, publish, after) => {
    const release = observeBase(request, publish, after);
    if (request.kind !== "world") return release;
    const releaseViews = views.subscribe((intent) =>
      publish({ kind: "event", key: readingKey(request), value: intent }),
    );
    return () => {
      releaseViews();
      release();
    };
  };

  // Read at each use: a composition without a journal fails closed there, not at construction.
  const receiptsNow: TimelineReceipts =
    options.timelineReceipts ??
    (() => timelineReceipts(options.journal ?? telemetryOf(options).journal));
  const writes = {
    apply: {
      schema: applyBody,
      hint: "expected { patches, expectedRevision, press, kind? }",
      run: (scope: WorkKey, route: string, by: "pea" | "human", body: unknown) => {
        // A host-authored Work (findings, ADR 0035 rule 9) has no generic door: its spec names the one command.
        const hostAuthored = hostAuthoredRefusal(work.spec(route));
        if (hostAuthored) throw Error(hostAuthored);
        const write = body as z.infer<typeof applyBody>;
        // A raw restore (the browser journal's undo, until it moves to the step door) meets the same
        // Timeline admission as the step door: own step, next step, no Revit write holding it.
        return work.write(
          scope,
          route,
          by,
          write,
          write.kind === "restore" ? receiptsNow : undefined,
        );
      },
    },
    history: {
      schema: historyBody,
      hint: "expected { direction: undo | redo, works, expected }: read work.timeline and send back its undo or redo",
      // Undo is per author on every Work (ADR 0042); the URL's Work is checked like any write and
      // the step is chosen across `works`, to which the host adds the document's findings Work.
      run: (_scope: WorkKey, _route: string, by: "pea" | "human", body: unknown, caller: Caller) =>
        hostTimeline(work, receiptsNow, async () =>
          z
            .array(
              documentRefSchema.extend({
                address: addressSchema.nullable(),
                projectHome: z.string().nullable().optional(),
              }),
            )
            .parse((await options.navigation?.documents()) ?? []),
        ).step(body as z.infer<typeof historyBody>, caller, by),
    },
  } as Record<
    string,
    {
      schema: z.ZodType;
      hint: string;
      run: (
        s: WorkKey,
        r: string,
        by: "pea" | "human",
        b: unknown,
        caller: Caller,
      ) => Promise<unknown>;
    }
  >;

  async function handle(request: Request, invocation: PeRouteInvocation = {}): Promise<Response> {
    const caller = currentCaller();
    const url = new URL(request.url);
    const method = request.method;
    const declared = matchPeRoute(method, url.pathname);
    if (!declared || declared.route.owner !== "pe") return json({ error: "Unknown Pe route" }, 404);
    const denied = historicalPeRefusal(options.inputs, method, declared.id);
    if (denied) throw denied;
    if (declared.id === "space.scene-artifact") {
      const id = declared.params.id!;
      if (!/^[a-f0-9]{64}$/.test(id)) return json({ error: "Invalid scene id" }, 400);
      try {
        const bytes = await readFile(
          join(hostOwnership.rootPath, "cache", "space-scenes", `${id}.bin`),
        );
        if (createHash("sha256").update(bytes).digest("hex") !== id)
          return json({ error: "Scene artifact integrity failed" }, 409);
        return new Response(bytes, {
          headers: {
            "content-type": "application/octet-stream",
            "cache-control": "private, max-age=31536000, immutable",
          },
        });
      } catch {
        return json(
          { error: "Scene artifact unavailable; capture it again from its document" },
          404,
        );
      }
    }
    if (graphRouteIds.includes(declared.id)) {
      const read = invocation.readGraph ?? options.readGraph;
      if (!read) return json({ error: "Host read graph is unavailable" }, 503);
      return json(await read(await request.json()));
    }
    if (declared.id === "places.get") {
      if (!shell) return json({ error: "Shell state unavailable" }, 503);
      const reading = shell.read().Places.outcome;
      return reading.kind === "success" ? json(reading.value) : json({ error: reading.error }, 503);
    }
    if (declared.id === "places.put") {
      if (!shell) return json({ error: "Shell state unavailable" }, 503);
      return json(shell.act(peRoutes["places.put"].body.parse(await request.json())));
    }
    if (declared.id === "homes.get") return json(homesStatus());
    if (declared.id === "homes.put") {
      const body = await request.json();
      try {
        return json(await writeHomesConfig(body));
      } catch (error) {
        return json(
          {
            error: {
              code: "homes.refused",
              message: error instanceof Error ? error.message : String(error),
            },
          },
          400,
        );
      }
    }
    if (declared.id === "features.get")
      return Response.json(hostDescriptor(resolveHostVersion()), {
        headers: options.inputs
          ? { "x-pe-source": JSON.stringify(options.inputs.source) }
          : undefined,
      });
    if (declared.id === "machine.bootstrap") {
      const receipt = await alignBootstrap(
        await request.json(),
        caller,
        telemetryOf(options).journal,
      );
      return json(receipt);
    }
    if (method === "GET" && declared.id === "family.spec") {
      const scope = readSessionScope(Object.fromEntries(request.headers));
      const document =
        scope.bridgeSessionId && scope.openDocumentId && invocation.document
          ? await invocation.document({
              session: scope.bridgeSessionId,
              openId: scope.openDocumentId,
            })
          : null;
      return familySpecAsset(url, undefined, document?.projectHome);
    }
    const parts = url.pathname.split("/").slice(2).map(decodeURIComponent); // drop "", "pe"
    const body = () =>
      request.json().catch((error) => {
        console.error("pe-routes: asynchronous operation failed", error);
        return null;
      });

    if (method === "GET" && declared.id === "contributions.read") {
      const key = url.searchParams.get("key") ?? "";
      if (!parseContributionKey(key))
        return json({ error: "Expected a canonical contribution key" }, 400);
      const value = await Promise.resolve()
        .then(() => options.contributionRead?.(key, url.searchParams.get("sha256") ?? undefined))
        .catch((error: unknown) => {
          if (error instanceof PackageDiscoveryExceeded)
            return json({ code: error.code, error: error.message, message: error.message }, 503);
          throw error;
        });
      if (value instanceof Response) return value;
      return value
        ? json(value)
        : json(
            { error: "Admitted contribution revision unavailable; rediscover before reading." },
            409,
          );
    }

    if (method === "GET" && declared.id === "navigation.get") {
      try {
        return json(await readNavigation(work, options.navigation));
      } catch (error) {
        return json({ error: message(error) }, 502);
      }
    }
    if (method === "GET" && declared.id === "thread-work.get") {
      try {
        return json(await readThreadWork(work, options.navigation));
      } catch (error) {
        return json({ error: message(error) }, 502);
      }
    }
    if (method === "GET" && declared.id === "work.resume") {
      const id = url.searchParams.get("id");
      if (!id || id.length > 16384) return json({ error: "Expected a saved Work id" }, 400);
      try {
        const resumed = await resumeWork(work, id, options.navigation);
        return resumed
          ? json(resumed)
          : json({ error: "Saved Work was not found; nothing was changed" }, 404);
      } catch (error) {
        return json({ error: message(error) }, 502);
      }
    }
    if (declared.id === "turn.element-names") {
      if (!options.turnElementNames)
        return json({ error: "Turn element names are unavailable" }, 503);
      try {
        const input = peRoutes["turn.element-names"].body.parse(await request.json());
        return json(await options.turnElementNames(input));
      } catch (error) {
        return json(
          { error: message(error) },
          error instanceof z.ZodError || error instanceof SyntaxError ? 400 : 409,
        );
      }
    }
    if (method === "GET" && declared.id === "capabilities.find") {
      if (!options.capabilityCatalog) return json({ error: "no capability catalog" }, 503);
      const scope = workKey(url, "", "read");
      if (scope instanceof Response) return scope;
      try {
        const query = url.searchParams;
        const catalog = await options.capabilityCatalog.read({
          bridgeSessionId:
            scope.binding === "open" ? scope.open.session : (query.get("session") ?? undefined),
          openDocumentId: scope.binding === "open" ? scope.open.openId : undefined,
          session: query.has("sdk")
            ? sdkSessionSelectionSchema.parse(JSON.parse(query.get("sdk")!))
            : undefined,
        });
        // Open and recent documents are rows too, so every door's one search finds them to mention.
        const capabilities = [
          ...catalog.capabilities,
          ...documentRows(catalog),
          ...recentRows(catalog),
        ];
        const filtering = ["query", "kind", "needs", "mutates", "limit"].some((name) =>
          query.has(name),
        );
        const mutates = query.get("mutates");
        if (mutates !== null && mutates !== "true" && mutates !== "false")
          return json({ error: "mutates must be true or false" }, 400);
        const filters = z
          .object({
            query: z.string().optional(),
            kind: capabilityKindSchema.optional(),
            needs: capabilityNeedsSchema.optional(),
            limit: z.coerce.number().int().min(1).max(500).optional(),
          })
          .safeParse({
            query: query.get("query") ?? undefined,
            kind: query.get("kind") ?? undefined,
            needs: query.get("needs") ?? undefined,
            limit: query.get("limit") ?? undefined,
          });
        if (!filters.success)
          return json({ error: "Invalid catalog filters", diagnostics: filters.error.issues }, 400);
        return json({
          ...catalog,
          capabilities: filtering
            ? findCapabilities(capabilities, {
                ...filters.data,
                ...(mutates !== null ? { mutates: mutates === "true" } : {}),
              })
            : capabilities,
        });
      } catch (error) {
        return json({ error: message(error) }, 502);
      }
    }
    if (method === "POST" && declared.id === "resources.subscriptions")
      return updateResourceSubscriptions(
        request,
        observe,
        invocation.resourceOwner,
        resourceReadingSchema,
      );
    if (method === "GET" && declared.id === "resources.stream")
      return resourceResponse(
        request,
        invocation.observe ?? observe,
        undefined,
        observe,
        invocation.closeResources,
        invocation.resourceOwner,
        resourceReadingSchema,
      );
    // Agent feedback (owner ruling 2026-10-14): any admitted caller may file; the host stamps it.
    if (method === "POST" && declared.id === "agent-feedback.submit") {
      const parsed = agentFeedbackSchema.safeParse(await body());
      if (!parsed.success) return json({ error: "invalid agent feedback" }, 400);
      const thread = callerThread(caller);
      try {
        return json(
          await telemetryOf(options).submitAgentFeedback(
            parsed.data,
            caller.kind,
            thread,
            thread ? (options.reportContext?.(thread) ?? null) : null,
          ),
        );
      } catch {
        return json({ error: "Agent feedback could not be kept locally" }, 503);
      }
    }
    if (
      method === "POST" &&
      (declared.id === "feedback.submit" ||
        declared.id === "diagnostics.submit" ||
        declared.id === "feedback.deliver")
    ) {
      if (caller.kind !== "human")
        return Response.json(
          { error: "human.only: Feedback and browser diagnostics require a human caller." },
          { status: 403, headers: refusalHeaders("human.only") },
        );
      const telemetry = telemetryOf(options);
      if (declared.id === "diagnostics.submit") {
        const parsed = diagnosticsSchema.safeParse(await body());
        if (!parsed.success) return json({ error: "invalid diagnostics" }, 400);
        try {
          await telemetry.diagnostics(parsed.data, request.headers.get("x-pe-web-build"));
          return json({ accepted: true });
        } catch {
          return json({ error: "Diagnostic receipt persistence failed" }, 503);
        }
      }
      if (parts[2] === "deliver") {
        const id = z.uuid().safeParse(parts[1]);
        if (!id.success) return json({ error: "invalid feedback id" }, 400);
        const result = await telemetry.deliverFeedback(id.data);
        return result ? json(result) : json({ error: "Feedback receipt unavailable" }, 404);
      }
      const parsed = feedbackSchema.safeParse(await body());
      if (!parsed.success) return json({ error: "invalid feedback" }, 400);
      try {
        return json(
          await telemetry.submitFeedback(parsed.data, request.headers.get("x-pe-web-build")),
        );
      } catch {
        return json({ error: "Feedback could not be kept locally" }, 503);
      }
    }

    // Web read of the receipt spine, including turn/permission facts. Local thread ids are mapped
    // by the owner; query joins and the returned envelopes remain opaque.
    if (method === "GET" && declared.id === "receipts.read") {
      const journal = telemetryOf(options).journal;
      let query: unknown;
      try {
        query = JSON.parse(url.searchParams.get("query") ?? "{}");
      } catch {
        return json({ error: "invalid receipt query" }, 400);
      }
      const parsed = receiptQuerySchema.safeParse(query);
      if (!parsed.success) return json({ error: "invalid receipt query" }, 400);
      const q = { ...parsed.data };
      if (url.searchParams.has("thread"))
        q.threadId = await journal.opaqueId("thread", url.searchParams.get("thread")!);
      return json(await journal.read(q));
    }

    // The host log after a cursor, one bounded page: the read door for every ordered history.
    if (method === "GET" && declared.id === "log.read") {
      const query = z
        .object({
          after: z.coerce.number().int().nonnegative().default(0),
          kind: z.enum(["thread", "receipt", "notice"]).optional(),
          thread: z.string().min(1).optional(),
          limit: z.coerce.number().int().min(1).max(HOST_LOG_PAGE_MAX).default(500),
        })
        .safeParse(Object.fromEntries(url.searchParams));
      if (!query.success) return json({ error: "invalid log query" }, 400);
      const { after, kind, thread, limit } = query.data;
      const { gap, entries } = options.log!.read(after, ({ event }) => {
        const of = event.kind === "oversize" ? event.of : event.kind;
        const owner =
          event.kind === "thread"
            ? event.thread
            : event.kind === "oversize"
              ? event.ref.thread
              : null;
        return (!kind || of === kind) && (!thread || owner === thread);
      });
      const page = entries.slice(0, limit);
      return json({
        entries: page,
        gap,
        next: page.at(-1)?.id ?? after,
        more: entries.length > limit,
      });
    }

    // One channel for every route that leases a view (`leasesView`): builtin or registered opt-in.
    if (parts[0] === "route-view" && parts[1] && views.leasesView(parts[1])) {
      const route = parts[1];
      const instance = parts[2];
      if (method === "POST" && instance === "open") {
        const parsed = routeViewOpenSchema.safeParse(await body());
        if (!parsed.success)
          return json({ ok: false, error: `invalid ${route} open command` }, 400);
        if (caller.kind === "pea" && caller.thread !== parsed.data.thread)
          return json(
            { ok: false, error: "A Pea context may only open a tool for its own conversation" },
            403,
          );
        const result = views.open(route, parsed.data);
        return json(result, result.ok ? 200 : 400);
      }
      if (method === "PUT" && !instance) {
        const parsed = routeViewSchema.safeParse(await body());
        return parsed.success && parsed.data.route === route
          ? json(views.publish(parsed.data))
          : json({ error: `invalid ${route} view` }, 400);
      }
      if (method === "GET" && !instance) {
        const thread = url.searchParams.get("thread");
        if (!thread) return json({ error: "thread required" }, 400);
        const result = views.select(thread, route, url.searchParams.get("instance") ?? undefined);
        if (!result || "ok" in result)
          return json(result ?? { ok: false, error: "view unavailable" }, 409);
        const mounted = mountedWorkKeySchema.safeParse(result.context.work);
        const mountedWork =
          mounted.success && mounted.data.route === route
            ? await (invocation.work
                ? work.view(mounted.data, route, invocation.work)
                : work.viewUncaptured(mounted.data, route))
            : null;
        return json({ ...result, ...(mountedWork ? { work: mountedWork } : {}) });
      }
      if (method === "POST" && instance === "set") {
        const parsed = routeViewSetSchema.safeParse(await body());
        if (!parsed.success)
          return json({ ok: false, error: `invalid ${route} view command` }, 400);
        const { thread, instance: target, revision, patch } = parsed.data;
        if (caller.kind === "pea" && caller.thread !== thread)
          return json(
            { ok: false, error: "A Pea context may only move a view for its own conversation" },
            403,
          );
        const result = await views.set(thread, route, target, revision, patch);
        return json(result, (result as { ok: boolean }).ok ? 200 : 409);
      }
      if (method === "POST" && instance === "ack") {
        const parsed = routeViewAckSchema.safeParse(await body());
        if (!parsed.success) return json({ ok: false, error: `invalid ${route} view ack` }, 400);
        const result = views.ack(parsed.data);
        return json(result, result.ok ? 200 : 409);
      }
      if (method === "DELETE" && instance) {
        views.remove(instance);
        return json({ ok: true });
      }
    }

    // Discovery is unscoped; every document read or write names one Work key.
    const [head, route, verb, extra] = parts;
    if (head === "route-state" && extra === undefined) {
      // Door 9: the author is the host-minted caller, never the path. Reads are free.
      if (method === "GET" && !route) return json(work.list());
      if (method === "GET" && route && !verb) {
        const scope = await routeWorkKey(url, route, "read", caller, invocation.document);
        if (scope instanceof Response) return scope;
        try {
          // Direct inspection compositions have no read graph. HTTP composition supplies invocation.work.
          const view = await (invocation.work
            ? work.view(scope, route, invocation.work)
            : work.viewUncaptured(scope, route));
          return view ? json(view) : json({ error: `unknown route '${route}'` }, 404);
        } catch (error) {
          if (isDoorFailure(error)) throw error;
          return json({ error: message(error) }, 403);
        }
      }
      const write = method === "POST" && route && verb ? writes[verb] : undefined;
      if (write && route && caller.kind !== "human" && caller.kind !== "pea")
        return Response.json(
          {
            ok: false,
            kind: "error",
            error:
              caller.kind === "page"
                ? `page.use-page-door: Pages act through /pages/<slug>/act, not /pe/route-state.`
                : "context.missing: Refused at /pe/route-state: no caller context. Anonymous loopback calls are read-only; run this from Pea, the web app, or a bound Page.",
            refusal: {
              code: caller.kind === "page" ? "page.use-page-door" : "context.missing",
              door: url.pathname,
              reason:
                caller.kind === "page"
                  ? "Pages act through /pages/<slug>/act."
                  : "Anonymous loopback calls are read-only.",
            },
          },
          {
            status: 403,
            headers: refusalHeaders(
              caller.kind === "page" ? "page.use-page-door" : "context.missing",
            ),
          },
        );
      if (write && route) {
        const by = workAuthorOf(caller);
        const scope = await routeWorkKey(url, route, "write", caller);
        if (scope instanceof Response) return scope;
        const parsed = write.schema.safeParse(await body());
        if (!parsed.success) {
          // Name the first failing field and the schema's word for its shape.
          const issue = parsed.error.issues[0]!;
          const field = issue.path
            .map((key) => (typeof key === "number" ? `[${key}]` : `.${String(key)}`))
            .join("")
            .replace(/^\./, "");
          const error = `invalid body at ${field || "the body"}: ${issue.message}`;
          return json({ ok: false, kind: "error", error, hint: write.hint }, 400);
        }
        try {
          return json(await write.run(scope, route, by, parsed.data, caller));
        } catch (error) {
          return json(
            {
              ok: false,
              kind: "error",
              error: message(error),
              hint: "re-read the document before retrying.",
            },
            403,
          );
        }
      }
    }
    return json({ error: `No route ${method} ${url.pathname}` }, 404);
  }

  return {
    workspace: work,
    observe,
    fetch: handle,
  };
}

/**
 * The WorkKey a request names: `?work=<id>` for a standalone workspace, `?target=<address>` for
 * document-scoped Work, neither for the host-only Work. `open=<session>/<openId>` is the exact
 * document lifetime: alone it keys an unsaved document's retained Work; beside a Target it is what
 * a Save As migration carries over from.
 */
function workKey(url: URL, route: string, shape: "read" | "write"): WorkKey | Response {
  const query = (name: string) => url.searchParams.get(name)?.trim() || undefined;
  const invalid = (error: string) =>
    json(shape === "read" ? { error } : { ok: false, kind: "error", error, hint: error }, 400);
  const work = query("work");
  const target = query("target");
  if (work) {
    if (target || work.length > 200) return invalid("Provide exactly one Work key");
    return bindWork(route, null, work);
  }
  const open = query("open");
  let ref: { session: string; openId: string } | undefined;
  if (open) {
    const cut = open.indexOf("/");
    const parsed = documentRefSchema.safeParse({
      session: open.slice(0, Math.max(cut, 0)),
      openId: open.slice(cut + 1),
    });
    if (cut < 1 || !parsed.success)
      return invalid("invalid open document: expected <session>/<openId>");
    ref = parsed.data;
  }
  if (!target) return bindWork(route, null, undefined, ref);
  const parsed = addressSchema.safeParse(target);
  if (!parsed.success) return invalid("invalid Target: expected a document Address");
  return bindWork(route, parsed.data, undefined, ref);
}

/**
 * The host-owned `/pe/*` surface over one bridge (or none): harness threads with their heads, and
 * route Work, Readings and the capability catalog. Wires the Work into the action owner and the
 * document-close sweep.
 */
export function createContributionContent(options: {
  /** The agent's working directory: the harness skill projections land here, never in a home. */
  worldRoot: import("@pe/host-contracts/kinds").StateDirectory;
  /** The user home that authors `Skills/` and, by default, `Pages/`; the user root when omitted. */
  homeRoot?: string | (() => string | undefined);
  /** Scratch Pages in read order; the home's `Pages` when omitted (an isolated test world). */
  pagesRoots?: readonly string[] | (() => readonly string[]);
  packages?: typeof listPackages;
  pages?: (packages: readonly AdmittedPackage[]) => Promise<readonly PageDescriptor[]>;
  /** Runs beside the census. Honor cancellation before home writes; shutdown never joins it. */
  bootstrap?: (signal: AbortSignal) => Promise<unknown>;
  decisionsMachine?: import("@pe/host-contracts/kinds").StateRoot;
  changed?: () => void;
}) {
  const homeRoot = () =>
    typeof options.homeRoot === "function" ? options.homeRoot() : (options.homeRoot ?? userRoot());
  const pagesRoots = () => {
    if (typeof options.pagesRoots === "function") return options.pagesRoots();
    const home = homeRoot();
    return options.pagesRoots ?? (home ? [join(home, "Pages")] : []);
  };
  const revisions = new Map<string, Map<string, unknown>>();
  const latest = new Map<string, unknown>();
  let snapshot: Promise<CapabilityContent> | undefined;
  let observedAt = 0;
  let pending = false;
  let bootstrapProblem: string | undefined;
  let admitted: readonly AdmittedPackage[] = [];
  const lifecycle = createPackageLifecycle({
    machine: options.decisionsMachine,
    packages: options.packages,
    changed: () => {
      snapshot = undefined;
      latest.clear();
      options.changed?.();
    },
  });
  // Shipped examples are optional content, not a prerequisite for the host door. The import races
  // the start census, and `activateImportedPackage` waits for that census, so what the import adds
  // is activated by name either way. Reconcile after import and invalidate the catalog so the home page
  // discovers them without restarting.
  const bootstrapStop = new AbortController();
  void Promise.resolve()
    .then(async () => {
      if (!options.bootstrap) return;
      bootstrapStop.signal.throwIfAborted();
      await options.bootstrap(bootstrapStop.signal);
      bootstrapStop.signal.throwIfAborted();
      await lifecycle.refresh();
      snapshot = undefined;
      options.changed?.();
    })
    .catch((error) => {
      if (bootstrapStop.signal.aborted) return;
      bootstrapProblem = `Shipped Pods unavailable: ${String(error)}`;
      snapshot = undefined;
      options.changed?.();
    });
  const remember = (key: string, value: { sha256: string } & Record<string, unknown>) => {
    let versions = revisions.get(key);
    if (!versions) revisions.set(key, (versions = new Map()));
    if (!versions.has(value.sha256)) versions.set(value.sha256, value);
    if (versions.size > 4) versions.delete(versions.keys().next().value!);
    latest.set(key, value);
  };
  const memberValue = (bytes: Uint8Array, sha256: string) => ({
    content: new TextDecoder().decode(bytes),
    bytesBase64: Buffer.from(bytes).toString("base64"),
    sha256,
  });
  /** Scratch Page rows with their content remembered for member reads. */
  function pageRows(descriptors: readonly PageDescriptor[]): Capability[] {
    return descriptors
      .filter((p) => p.key !== null && p.openUrl !== null)
      .filter((p) => parseContributionKey(p.key!)?.packageId === "pages")
      .map((p) => {
        const ref = parseContributionKey(p.key!)!;
        remember(p.key!, memberValue(p.entry.bytes, p.entry.sha256));
        return {
          key: p.key!,
          kind: "page",
          title: p.title,
          description: "Page shared state and binding.",
          needs: "nothing",
          effect: "query",
          mutates: false,
          principal: ["human", "pea", "page", "external-mcp"],
          input: {},
          source: "pages",
          rank: 1,
          package: { id: "pages", path: `${ref.path}/index.html`, sha256: p.entry.sha256 },
          projection: { openUrl: p.openUrl!, pane: "page" },
        };
      });
  }
  async function build(): Promise<CapabilityContent> {
    const userHome = homeRoot();
    if (!userHome) throw new ContentHomeUnavailable();
    await lifecycle.ready;
    const listing = lifecycle.listing();
    admitted = lifecycle.packages();
    const allDescriptors = options.pages
      ? await options.pages(admitted)
      : await pageDescriptors(admitted, pagesRoots());
    const descriptors = allDescriptors.filter((p) => p.key !== null && p.openUrl !== null);
    const scratch = allDescriptors.filter((p) => p.pod === null).map((p) => p.slug);
    const collisions = pageFolderCollisions(scratch);
    const diagnostics: CapabilityCatalog["diagnostics"] = [
      ...collisions.map((folders) => ({
        code: "page.folder-collision" as const,
        folders,
        message: `Page folders ${folders.join(", ")} differ only by case; none is a Page until all but one are renamed.`,
      })),
      ...allDescriptors
        .filter(
          (p) => p.pod === null && !isCanonicalSlug(p.slug) && !collisions.flat().includes(p.slug),
        )
        .map((p) => {
          const canonicalSlug =
            p.slug
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, "-")
              .replace(/^-+|-+$/g, "") || "page";
          return {
            code: "page.noncanonical-folder" as const,
            folder: p.slug,
            canonicalSlug,
            message: p.key
              ? `'${p.slug}' works as ${p.key}; '${canonicalSlug}' would be its canonical slug.`
              : `${p.reason} Rename it to '${canonicalSlug}' (or another distinct name).`,
          };
        }),
    ];
    const pageProjections = new Map(
      descriptors.map((p) => [p.key, { openUrl: p.openUrl!, pane: "page" }]),
    );
    const packages = admitted.map((pod) =>
      packageProjectionSchema.parse({
        id: pod.id,
        folder: pod.folder,
        members: pod.members.map((m) => ({
          path: m.path,
          sha256: m.sha256,
          sizeBytes: m.bytes.length,
        })),
        diagnostics: pod.diagnostics.map((d) => ({
          code: d.code,
          message: d.message,
          severity: d.severity,
          path: d.path ?? undefined,
        })),
        contributions: pod.contributions.map((c) => ({
          key: c.key,
          sourcePath: c.memberPath,
          title: `${pod.name}: ${c.name}`,
          description: c.description ?? "",
          projection: pageProjections.get(c.key),
          ...(c.mode ? { mode: c.mode } : {}),
        })),
      }),
    );
    const packagedSkills = admitted.flatMap((pod) =>
      pod.discoveryFailure || pod.diagnostics.some((d) => d.severity === "error")
        ? []
        : pod.contributions
            .filter((c) => c.kind === "skill")
            .map((c) => {
              const prefix = `${c.path}/`;
              return skillSnapshot(
                pod.id,
                c.path.split("/").at(-1)!,
                pod.members
                  .filter((m) => m.path.startsWith(prefix))
                  .map((m) => ({
                    path: m.path.slice(prefix.length),
                    sha256: m.sha256,
                    bytes: m.bytes,
                  })),
              );
            }),
    );
    const publication = await publishPeaSkills(
      { productHomePath: userHome, agent: options.worldRoot, captureDirectory },
      packagedSkills,
      lifecycle.skills(),
    );
    latest.clear();
    for (const pod of admitted) {
      if (pod.discoveryFailure) continue;
      if (pod.diagnostics.some((d) => d.severity === "error")) continue;
      const frozen = await capturePackage(pod);
      for (const member of pod.members) {
        const value = memberValue(member.bytes, member.sha256);
        remember(contributionKey({ kind: "member", packageId: pod.id, path: member.path }), value);
        for (const c of pod.contributions.filter((c) => c.memberPath === member.path))
          remember(c.key, {
            ...value,
            folder: pod.folder,
            ...(c.kind === "script"
              ? { sha256: scriptSourceRevision(pod.members), sourceBundle: frozen.sourceBundle }
              : {}),
          });
      }
    }
    for (const skill of publication.skills) {
      const entry = skill.files.find((f) => f.path === "SKILL.md")!;
      remember(skill.key, {
        content: skill.content,
        bytesBase64: Buffer.from(entry.bytes).toString("base64"),
        sha256: entry.sha256,
      });
    }
    const pages = pageRows(descriptors);
    return {
      packages,
      skills: publication.skills,
      pages,
      diagnostics,
      // Pod problems answer for `packages`; only the skill publication's own notices answer for `skills`.
      sourceDiagnostics: {
        packages: [
          ...(bootstrapProblem ? [bootstrapProblem] : []),
          ...listing.unreadable.map((d) => `${d.folder}: ${d.message}`),
          ...listing.packages.flatMap((p) =>
            p.diagnostics.map((d) => `${p.id}/${d.path}: ${d.message}`),
          ),
          ...lifecycle
            .inventory()
            .filter((p) => p.status !== "active")
            .map((p) => `${p.id}: ${p.status}${p.error ? `: ${p.error}` : ""}`),
        ],
        skills: [...publication.notices],
      },
    };
  }
  return {
    lifecycle,
    close: async () => {
      // Optional first-run imports never hold host shutdown. Their owner checks the signal
      // before publishing more home bytes; an uncancellable read may finish without publishing.
      bootstrapStop.abort();
      await lifecycle.close();
    },
    read: () => {
      if (!snapshot || (!pending && Date.now() - observedAt >= 30_000)) {
        pending = true;
        snapshot = build()
          .catch((error) => {
            snapshot = undefined;
            throw error;
          })
          .finally(() => {
            observedAt = Date.now();
            pending = false;
          });
      }
      return snapshot;
    },
    /** Scratch Pages are files an agent writes at any moment; they are never served from the 30 s snapshot. */
    pages: async (pointer?: string | null) => {
      await contentRootsReady(pointer);
      const descriptors = options.pages
        ? await options.pages(admitted)
        : await scratchPageDescriptors(pointer ? productPagesRoots(pointer) : pagesRoots());
      return pageRows(descriptors);
    },
    member: async (key: string, sha256?: string) => {
      const ref = parseContributionKey(key);
      // The catalog is a 30 s projection. A named Pod read validates its own bytes and every
      // identity now; explicit hashes still name retained immutable revisions of that member.
      if (ref && (admitted.some((pod) => pod.id === ref.packageId) || !latest.has(key))) {
        const listing = await (options.packages ?? listPackages)({ packageId: ref.packageId });
        const [pod, ...duplicates] = listing.packages.filter((pod) => pod.id === ref.packageId);
        if (!pod || duplicates.length) return undefined;
        requirePackageAvailable(pod);
        if (
          pod.diagnostics.some((issue) => issue.severity === "error") ||
          !(await activePackages([pod], undefined, [], lifecycle)).length
        )
          return undefined;
        const path =
          ref.kind === "member"
            ? ref.path
            : pod.contributions.find((row) => row.key === key)?.memberPath;
        const member = pod.members.find((member) => member.path === path);
        if (!member) return undefined;
        const value = memberValue(member.bytes, member.sha256);
        remember(
          key,
          ref.kind === "script"
            ? {
                ...value,
                folder: pod.folder,
                sha256: scriptSourceRevision(pod.members),
                sourceBundle: (await capturePackage(pod)).sourceBundle,
              }
            : ref.kind === "page"
              ? { ...value, folder: pod.folder }
              : value,
        );
      }
      return latest.has(key)
        ? sha256
          ? revisions.get(key)?.get(sha256)
          : latest.get(key)
        : undefined;
    },
  };
}

/** The exporter a route needs but its composition did not provide; reading it is a wiring fault. */
const missingTelemetry = (): ReceiptExporter => {
  throw Error("Receipt export is unavailable: provide ReceiptExport.");
};
const telemetryOf = (options: { telemetry?: ReceiptExporter }) =>
  options.telemetry ?? missingTelemetry();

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
  const log = (entry: Effect.Effect<void>) => {
    // effect-edge: island, phase 5
    Effect.runSync(entry);
  };
  const flushPackageScanLog = bindPackageScanLogger(
    (message) => log(Effect.logInfo(message).pipe(Effect.provide(runtime))),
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
      // effect-edge: island, phase 5
      Effect.runSync(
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
      // effect-edge: island, phase 5
      const matches = Effect.runSync(bridge.list).flatMap((session) =>
        session.connected && session.sessionId
          ? (session.state?.openDocuments ?? []).flatMap((doc) => {
              const address = addressSchema.safeParse(doc.address).data ?? null;
              const matching =
                request.kind === "open"
                  ? session.sessionId === request.ref.session && doc.openId === request.ref.openId
                  : session.sessionId === request.session &&
                    address !== null &&
                    sameAddress(address, request.address);
              return matching
                ? [
                    {
                      ref: { session: session.sessionId!, openId: doc.openId },
                      address,
                      name: doc.title,
                    },
                  ]
                : [];
            })
          : [],
      );
      return matches.length === 1 ? matches[0]! : null;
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
      // effect-edge: island, phase 5
      const sessions = await Effect.runPromise(bridge.list);
      return sessions.flatMap((session) =>
        session.connected && session.sessionId
          ? (session.state?.openDocuments ?? []).map((document) => ({
              session: session.sessionId!,
              openId: document.openId,
              address: document.address ?? null,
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
  let committedMachine:
    | { inputs: Partial<ShellVector>; value: NonNullable<NoticeSources["machine"]> }
    | undefined;
  const workInputs = () => {
    const current = shell.read();
    return { Inventory: current.Inventory.basis, Threads: current.Threads.basis };
  };
  const noticeCache: {
    receipts: Map<string, NoticeSources["receipts"][number]>;
    works?: { inputs: Partial<ShellVector>; value: NoticeSources["works"] };
  } = { receipts: new Map() };
  const projectNotices = (machine?: NonNullable<NoticeSources["machine"]>) => {
    const works = noticeCache.works;
    const rows = noticeRows(
      {
        threads: threads.historySnapshot(),
        receipts: [...noticeCache.receipts.values()],
        works: works && shell.matches(works.inputs) ? works.value : [],
        machine:
          machine ??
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
    const committedRows = shell.project(
      threads.shellSnapshot(),
      rows,
      machine ? { kind: "success", value: discoveryMachine(machine) } : undefined,
    );
    return { id: hostLog.last, rows: committedRows };
  };
  const notices = createNoticeFeed({
    build: () => projectNotices(),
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
          projectNotices(value);
          committedMachine = { inputs: { Inventory: inputs.Inventory }, value };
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
      content.pages(bridge ? (await documentHomes(bridge, scope)).pointer : undefined),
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
        // effect-edge: island, phase 5
        return Effect.runPromise(bridge.invoke(operation, input, ref.session, ref.openId));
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
    if (declared?.id === "notices.presence") {
      notices.beat(declared.params.caller!, await request.json());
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

/** Same declared Pe doors, with request-local source ports and no surrounding live services. */
const addPeHttpRoutes = (
  router: HttpRouter.HttpRouter,
  handlers: Readonly<
    Record<
      string,
      (request: Request, context: Context.Context<RequestIdentityKey>) => Promise<Response>
    >
  >,
  inputs?: HostInputContext["Service"],
) =>
  Effect.gen(function* () {
    for (const route of Object.values(peRoutes)) {
      const handle = handlers[route.owner];
      if (!handle) continue;
      yield* router.add(route.method, route.path, (request) =>
        Effect.gen(function* () {
          const context = yield* Effect.context<RequestIdentityKey>();
          const declared = matchPeRoute(
            request.method,
            new URL(request.originalUrl, "http://host").pathname,
          )!;
          if (
            request.headers["x-pe-history-point"] &&
            ![...graphRouteIds, "features.get", "capabilities.list"].includes(declared.id)
          )
            return yield* new InvalidRead({
              message: "needs live Revit",
              status: 409,
              problem: "history.read-only",
            });
          const denied = historicalPeRefusal(inputs, request.method, declared.id);
          if (denied) return yield* denied;
          let failure: import("@pe/host-internal/request-contracts").DoorFailure | undefined;
          const response = yield* HttpEffect.fromWebHandler((web) =>
            servePeRoute(web, (req) =>
              handle(req, context).catch((error) => {
                if (!isDoorFailure(error)) throw error;
                // The contract adapter normalizes thrown errors to 500. Return the typed failure to
                // the surrounding Effect so the host's one DoorFailure mapper retains its status/evidence.
                failure = error;
                return new Response(null, { status: error.status });
              }),
            ).then((response) => {
              if (inputs) response.headers.set("x-pe-source", JSON.stringify(inputs.source));
              return response;
            }),
          );
          if (failure) return yield* Effect.fail(failure);
          return response;
        }),
      );
    }
  });

const peOwnerHandler =
  (routes: ReturnType<typeof createPeRoutes>, invocation?: PeInvocationFactory) =>
  async (request: Request, context: Context.Context<RequestIdentityKey>) => {
    const ports = await invocation?.(context, request, routes.observe);
    let result: { response: Response } | { error: unknown };
    try {
      result = { response: await routes.fetch(request, ports) };
    } catch (error) {
      result = { error };
    }
    await ports?.finish?.(result);
    if ("error" in result) throw result.error;
    return result.response;
  };

export const peCoreRoutes = (
  routes: ReturnType<typeof createPeRoutes>,
  invocation: PeInvocationFactory,
  inputs?: HostInputContext["Service"],
) =>
  HttpRouter.use((router) =>
    addPeHttpRoutes(router, { pe: peOwnerHandler(routes, invocation) }, inputs),
  ).pipe(Layer.provide(httpProblems));

/** {@link makeHostPeRoutes} on the host's router. Harness children die when the launch scope closes. */
export const peRoutesLayer = (
  registrationsFactory?: typeof createRouteRegistrations,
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
      const runs = yield* RunRegistry;
      const captures = Option.getOrUndefined(yield* Effect.serviceOption(CaptureStore));
      const telemetry = yield* ReceiptExport;
      const {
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
      } = yield* makeHostPeRoutes(
        hostBaseUrl,
        bridge,
        runs,
        registrationsFactory,
        update,
        share,
        hostWork,
        captures,
        telemetry,
      );
      // Scoped: the layer closes with this one, which stops its poll and unsets the host face.
      const machineContext = yield* Layer.build(
        MachineOwner.layer(machineSpec.sources, machineSpec.options),
      );
      const machine = Context.get(machineContext, MachineOwner);
      yield* Effect.addFinalizer(() => Effect.sync(() => notices.close()));
      notices.start();
      if (bridge) {
        const release = bridge.subscribe((event) => {
          if (event.kind !== "event") inventoryInput.current = event;
        });
        yield* Effect.addFinalizer(() => Effect.sync(release));
        let rollover = false;
        const refresh = (roll: boolean) =>
          Effect.suspend(() => {
            rollover ||= roll;
            const sampled = inventoryInput.current;
            return bridge.list.pipe(
              Effect.flatMap(shellRoster),
              Effect.flatMap((snapshot) =>
                Effect.tryPromise({
                  try: async () => {
                    if (sampled !== inventoryInput.current) return;
                    const previous = inventoryInput.committed;
                    inventoryInput.committed = sampled;
                    try {
                      await shell.ingest(
                        snapshot,
                        (applications, finish) => {
                          inventoryInput.committed = previous;
                          const moves = applications.map(({ event, from, to }) => {
                            if (
                              !to ||
                              !event.fromFence ||
                              !event.toFence ||
                              event.fromFence.incarnationId !== event.toFence.incarnationId ||
                              event.fromFence.openId !== event.toFence.openId
                            )
                              throw Error("Save As lineage lacks an attested destination lifetime");
                            const lifetime = {
                              address: null,
                              ref: { session: to.ref.session, openId: event.fromFence.openId },
                            };
                            return { from: from ? [from, lifetime] : [lifetime], to };
                          });
                          const heads = applications.flatMap(({ from, to }) =>
                            from?.address && to?.address && from.ref.session === to.ref.session
                              ? [{ session: from.ref.session, from: from.address, to: to.address }]
                              : [],
                          );
                          return routes.workspace.applyDocumentLineage(moves, () => {
                            const notify = threads.heads.rekey(heads);
                            inventoryInput.committed = sampled;
                            finish(threads.shellSnapshot());
                            notify();
                          });
                        },
                        rollover,
                      );
                      rollover = false;
                    } catch (error) {
                      inventoryInput.committed = previous;
                      throw error;
                    }
                  },
                  catch: () => Error("Could not commit document inventory"),
                }),
              ),
              Effect.match({
                onSuccess: () => {},
                onFailure: (error) =>
                  shell.update({ Inventory: { kind: "failure", error: String(error) } }),
              }),
            );
          });
        const events = yield* PubSub.subscribe(bridge.events);
        yield* refresh(false);
        yield* Effect.forkScoped(
          PubSub.take(events).pipe(
            Effect.flatMap((event) =>
              event.kind === "event"
                ? Effect.void
                : refresh(event.kind === "connected" || event.kind === "disconnected"),
            ),
            Effect.forever,
          ),
        );
      } else
        yield* Effect.promise(() =>
          shell.ingest({ documents: [], sessions: { sessions: [] }, lineage: [] }),
        );
      const stopShellMachine = machine.observe(() => {});
      bindControl({
        heads: threads.heads.read,
        subscribeHeads: threads.heads.subscribe,
        acquired: machineAcquisition,
        acquiredSession: machineSessionAcquisition,
      });
      const unbindRevoke = bridge ? bindRevoke(yield* ActionJournalService, bridge) : undefined;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unbindRevoke?.();
          stopShellMachine();
          bindControl({
            heads: null,
            subscribeHeads: undefined,
            acquired: () => null,
            acquiredSession: () => null,
          });
        }),
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => plugins.close()));
      yield* Effect.addFinalizer(() => Effect.promise(() => providers.close()));
      // With Revit present the op and pod rows describe the connected session, so a session
      // arriving or leaving drops the 30 s cache; without Revit there is no bridge to watch.
      if (bridge)
        yield* Effect.forkScoped(
          Stream.fromPubSub(bridge.events).pipe(
            Stream.filter((e) => e.kind === "connected" || e.kind === "disconnected"),
            Stream.runForEach(() => Effect.sync(() => catalog.invalidate())),
          ),
        );
      tasks.start();
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          const closing = tasks.close();
          await threads.close();
          await closing;
        }),
      );
      const handlers = {
        tasks: tasks.fetch,
        threads: threads.fetch,
        pe: peOwnerHandler(routes, invocation),
        providers: providers.fetch,
        plugins: plugins.fetch,
      };
      yield* addPeHttpRoutes(
        router,
        handlers,
        Option.getOrUndefined(yield* Effect.serviceOption(HostInputContext)),
      );
    }),
  ).pipe(Layer.provide(httpProblems));

/** Outside request admission too: every declared HTTP door has the same refusal envelope. */
export const peApiErrorsLayer = HttpRouter.middleware(
  (handler) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const response = yield* handler;
      const path = new URL(request.originalUrl, "http://host").pathname;
      if (response.status < 400 || !matchPeRoute(request.method, path)) return response;
      return HttpServerResponse.fromWeb(
        yield* Effect.promise(() => normalizePeError(HttpServerResponse.toWeb(response))),
      );
    }),
  { global: true },
);
