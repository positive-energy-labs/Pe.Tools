import { StateUnavailable } from "@pe/host-contracts/kinds";
import { resourceReadingSchema } from "@pe/mcps/product-contracts";
import { sessionDoor } from "./engine/host.ts";
import type { SessionEnginePort } from "./engine/background.ts";
import {
  contentRootsReady,
  ContentHomeUnavailable,
  homesStatus,
  writeHomesConfig,
} from "./content-roots.ts";
import type { ShellState } from "./shell-state.ts";
import type { ShellDomain } from "../../../packages/agent-contracts/src/shell-state.ts";
import { workKeySchema as mountedWorkKeySchema } from "@pe/agent-contracts";
import { sdkSessionSelectionSchema, type DocumentKey, type JsonValue } from "@pe/agent-contracts";
import {
  documentKeySchema,
  bindWork,
  documentRows,
  doCapabilityKindOf,
  routeViewOpenSchema,
  viewOpenFields,
  routeViewSetSchema,
  routeViewSchema,
  readingKey,
  recentRows,
  contributionKey,
  routeOf,
  isCanonicalSlug,
  parseContributionKey,
  packageProjectionSchema,
  capabilityFindQuerySchema,
  findCapabilities,
  hostAuthoredRefusal,
  shellRefusalText,
  type PlaceOpenIdentity,
  type CapabilityCatalog,
  type WorkKey,
  type TurnElementNamesRequest,
  type TurnElementNamesObservation,
  type Caller,
  type ShellActResult,
} from "@pe/agent-contracts";

import { httpRoutes as peRoutes } from "@pe/agent-contracts/pe-api";
import { servePeRoute, matchPeRoute } from "@pe/mcps/product-catalog";
import { hostDescriptor } from "@pe/host-contracts/host-descriptor";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import { normalizePeError } from "@pe/host-contracts/pe-api";
import type { RequestIdentity as RequestIdentityKey } from "@pe/host-internal/request-contracts";
import { RequestIdentity } from "@pe/host-internal/request-identity";
import { publishPeaSkills, type CapabilityCatalogSource } from "@pe/mcps";
import {
  Demand,
  observeResources,
  resourceSnapshot,
  resourceResponse,
  updateResourceSubscriptions,
  ViewDeliveryBroker,
  RouteWorkspace,
  type ResourceObserver,
  type RouteDocumentStore,
  type RouteWorkspaceRegistration,
} from "@pe/runtime";
import { Context, Effect, Layer, Schema } from "effect";
import { agentSettingsActSchema } from "@pe/agent-contracts/agent-settings";
import { HttpEffect, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { createHash } from "node:crypto";
import { scriptSourceRevision } from "@pe/host-contracts/script-revision";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import type { CapabilityContent } from "../../../packages/mcps/src/pea/capabilities.ts";
import {
  personalSkillDirectories,
  skillSnapshot,
} from "../../../packages/mcps/src/pea/skill-publication.ts";
import { alignBootstrap } from "./bootstrap.ts";
import {
  callerThread,
  currentCaller,
  pageCatalogSession,
  refusalHeaders,
  REFUSAL_HEADER,
  workAuthorOf,
  workActorOf,
} from "./control.ts";
import { actCapability, actRefusal, type CapabilityActPorts } from "./capability-act.ts";
import { catalogCommandContext } from "@pe/host-internal/catalog-command-context";
import {
  appRouteByKey,
  appRouteMount,
  isDoToolRoute,
  routeFacingSchema,
} from "@pe/agent-contracts";
import { familySpecAsset } from "./family-spec.ts";
import { resolveHostVersion } from "./host-lifecycle.ts";
import { hostOwnership } from "./host-ownership.ts";
import { httpProblems, isDoorFailure } from "./http-problems.ts";
import { HostInputContext } from "./input-context.ts";

import { InvalidRead } from "@pe/host-internal/read-errors";
import { readThreadWork, resumeWork, type NavigationSources } from "./navigation.ts";
import type { ActionJournal } from "./action-journal.ts";
import { hostTimeline, timelineReceipts } from "./reads/work-timeline.ts";
import type { TimelineReceipts } from "@pe/runtime";
import { activePackages, createPackageLifecycle } from "./package-lifecycle.ts";
import {
  captureDirectory,
  capturePackage,
  listPackages,
  podIconResponse,
  productPodsRoots,
  projectPodsRoot,
  scriptCapabilityIcon,
  type AdmittedPackage,
  type PackageListing,
} from "./packages.ts";
import {
  pageCapabilityRows,
  packagePageDescriptors,
  scratchPageDescriptors,
  scratchPageFolders,
  pageFolderCollisions,
  productPagesRoots,
  type PageDescriptor,
} from "./page-libraries.ts";
import { PackageDiscoveryExceeded } from "./pod-capture.ts";
import { userRoot } from "@pe/host-contracts/product-paths";
import {
  graphRouteIds,
  peMountKind,
  requireHostMount,
  requirePeMount,
} from "./command-registry.ts";
import { type AgentReportContext, type ReceiptExporter } from "./receipt-export.ts";
import { AgentSettingsRefusal, type AgentSettingsDoor } from "./engine/agent-settings.ts";
import { readSessionScope } from "./sdk-session.ts";
import { documentRowSchema, type DocumentRow } from "./session-inventory.ts";
import type { PeaSessionPort } from "./reads/shell-timeline.ts";
export { fileRouteDocumentStore } from "./route-document-store.ts";

export interface HostWork {
  workspace: RouteWorkspace;
  registrations: readonly RouteWorkspaceRegistration[];
  /** Bound here to the thread service so the call route dispatches pointers into thread meta. */
  pointers?: ReturnType<typeof import("./thread-pointers.ts").threadPointerPort>;
  /** Bound here to the engine's session views so the Timeline reads Pea runs from them. */
  peaSessions?: PeaSessionPort;
}

export interface PeRoutesOptions {
  shell?: ShellState;
  agentSettings?: AgentSettingsDoor["Service"];
  inputs?: HostInputContext["Service"];
  /** The receipt owner for a confirmed document-reader send. */
  journal?: ActionJournal;
  /** The Timeline's receipts, when they do not come from `journal` (a host whose journal is reopened). */
  timelineReceipts?: TimelineReceipts;
  workspace?: RouteWorkspace;
  registrations: readonly RouteWorkspaceRegistration[];
  store?: RouteDocumentStore;
  navigation?: NavigationSources;
  turnElementNames?: (request: TurnElementNamesRequest) => Promise<TurnElementNamesObservation>;
  capabilityCatalog?: Pick<CapabilityCatalogSource, "read" | "search">;
  capabilityAct?: Pick<CapabilityActPorts, "hostBaseUrl" | "script" | "pages" | "postRevit">;
  podIconPackages?: (scope: HostSessionScope) => Promise<readonly AdmittedPackage[]>;
  revitCommandIcon?: (hash: string) => Buffer | null;
  contributionRead?: (key: string, sha256?: string) => unknown;
  observeHostResource?: ResourceObserver;
  /** Wraps every served Reading, Work included, e.g. with the host's document change mark. */
  markReadings?: (observe: ResourceObserver) => ResourceObserver;
  telemetry?: ReceiptExporter;
  navigationLog?: (
    receipt: import("@pe/agent-contracts").NavigationReceipt,
    join?: {
      browserSessionId?: string;
      requestId?: string;
    },
  ) => void;
  /** The running turn and harness behind a thread, for an agent report's stamps. */
  reportContext?: (thread: string) => AgentReportContext | null;
  /** The log from the composing HostLogService. */
  readGraph?: (request: unknown) => Promise<unknown>;
}
export interface PeRouteInvocation {
  readonly requestId?: string;
  readonly readGraph?: (request: unknown) => Promise<unknown>;
  readonly document?: (key: DocumentKey) => Promise<DocumentRow>;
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
const capabilityActResponse = (outcome: Awaited<ReturnType<typeof actCapability>>) =>
  outcome.kind === "refused" && outcome.code === "pod.discovery.exceeded"
    ? json({ ...outcome, notDispatched: true }, 503)
    : json(outcome);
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
/** A Place act's refusal, in words Pea and a person can act on. */
function placeRefusal(result: ShellActResult) {
  if (result.kind !== "refused") return { error: `unexpected ${result.kind}` };
  return {
    reason: result.reason,
    error: shellRefusalText(result.reason),
  };
}

export function createPeRoutes(options: PeRoutesOptions) {
  const shell = options.shell;
  if (!options.workspace && !options.store)
    throw Error("Pe routes require their canonical workspace or live store");
  const work =
    options.workspace ??
    new RouteWorkspace({
      registrations: options.registrations,
      store: options.store!,
      publicationActor: () => workActorOf(currentCaller()),
    });
  async function openPlace(
    identity: PlaceOpenIdentity,
    route: string,
    document: DocumentKey | null,
    fields: Record<string, JsonValue> | undefined,
    source: "page" | "pea" | "typed",
    show?: { thread: string; facing?: "tutorial" | "settings" },
  ) {
    if (!shell) return { ok: false as const, status: 503, error: "Shell state unavailable" };
    const result = await shell.answer(
      {
        kind: "open-place",
        reads: {},
        ...identity,
        destination: {
          route,
          document,
          work: null,
          ...(fields && { fields }),
          ...(show && { show }),
        },
      },
      (route, { thread, facing }, place) => views.opened(route, thread, place, facing),
    );
    options.navigationLog?.(
      {
        source,
        destination: routeOf(route),
        history: "none",
        place: result.kind === "place-saved" ? result.place.id : null,
        refusal: result.kind === "refused" ? result.reason : null,
      },
      { requestId: identity.requestId },
    );
    return result.kind === "place-saved"
      ? { ok: true as const, place: result.place, revision: result.bases.Places }
      : { ok: false as const, status: 409, ...placeRefusal(result) };
  }
  const views = new ViewDeliveryBroker(() => work.admittedRoutes());
  const workReads = new Demand();
  const resources = observeResources(work, (request, publish, after) => {
    if (request.kind === "shell" && shell)
      return shell.subscribe((value) =>
        publish({ kind: "snapshot", key: readingKey(request), value }),
      );
    const domain: ShellDomain | undefined = request.kind === "machine" ? "Machine" : undefined;
    if (shell && domain)
      return shell.subscribe(({ frames }) => {
        const frame = frames.find((entry) => entry.domain === domain);
        if (!frame) return;
        const result = frame.outcome;
        const key = readingKey(request);
        if (result.kind === "failure")
          return publish({ kind: "failure", key, error: result.error });
        publish({ kind: "snapshot", key, value: result.value });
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
        return () => {
          releaseWork();
          releaseContext?.();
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
    "work.apply": {
      schema: applyBody,
      hint: "expected { patches, expectedRevision, press, kind? }",
      run: (scope: WorkKey, route: string, _by: "pea" | "human", body: unknown, caller: Caller) => {
        // A host-authored Work (findings, ADR 0035 rule 9) has no generic door: its spec names the one command.
        const hostAuthored = hostAuthoredRefusal(work.spec(route));
        if (hostAuthored) throw Error(hostAuthored);
        const write = body as z.infer<typeof applyBody>;
        // A raw restore (the browser journal's undo, until it moves to the step door) meets the same
        // Timeline admission as the step door: own step, next step, no Revit write holding it.
        return work.write(
          scope,
          route,
          workActorOf(caller),
          write,
          write.kind === "restore" ? receiptsNow : undefined,
        );
      },
    },
    "work.history": {
      schema: historyBody,
      hint: "expected { direction: undo | redo, works, expected }: read work.timeline and send back its undo or redo",
      // Undo is per author on every Work (ADR 0042); the URL's Work is checked like any write and
      // the step is chosen across `works`, to which the host adds the document's findings Work.
      run: (_scope: WorkKey, _route: string, by: "pea" | "human", body: unknown, caller: Caller) =>
        hostTimeline(work, receiptsNow, async () =>
          z.array(documentRowSchema).parse((await options.navigation?.documents()) ?? []),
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
    if (method === "GET" && url.pathname.startsWith("/pe/pod-icons/"))
      return options.podIconPackages
        ? podIconResponse(
            url.pathname,
            await options.podIconPackages(readSessionScope(Object.fromEntries(request.headers))),
          )
        : new Response(null, { status: 404 });
    if (method === "GET" && url.pathname.startsWith("/pe/revit-command-icons/")) {
      const hash = /^\/pe\/revit-command-icons\/([a-f0-9]{64})\.png$/.exec(url.pathname)?.[1];
      const png = hash && options.revitCommandIcon?.(hash);
      return png
        ? new Response(Uint8Array.from(png), {
            headers: {
              "content-type": "image/png",
              "cache-control": "private, no-cache",
              "x-content-type-options": "nosniff",
            },
          })
        : new Response(null, { status: 404 });
    }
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
      const { outcome } = shell.read().Places;
      return outcome.kind === "success"
        ? Response.json(
            { ...outcome.value, ...shell.issuePlaceTicket() },
            {
              headers: { "cache-control": "no-store" },
            },
          )
        : json({ error: outcome.error }, 503);
    }
    if (declared.id === "places.put") {
      if (!shell) return json({ error: "Shell state unavailable" }, 503);
      try {
        return json(await shell.answer(peRoutes["places.put"].body.parse(await request.json())));
      } catch (error) {
        if (error instanceof StateUnavailable)
          return json({ error: "Could not read your saved tabs. Trying again." }, 503);
        throw error;
      }
    }
    if (declared.id === "homes.get") {
      try {
        return json(await homesStatus());
      } catch (error) {
        if (error instanceof StateUnavailable)
          return json(
            { error: "Could not read your saved content homes. Try again shortly." },
            503,
          );
        throw error;
      }
    }
    if (declared.id === "homes.put") {
      const body = await request.json();
      try {
        return json(await writeHomesConfig(body));
      } catch (error) {
        if (error instanceof StateUnavailable)
          return json(
            { error: "Could not read your saved content homes. Try again shortly." },
            503,
          );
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
      if (scope.documentKey) {
        const document = (await options.navigation?.documents()) ?? [];
        const matches = z
          .array(
            z.object({
              key: documentKeySchema.nullable(),
              projectHome: z.string().nullable().optional(),
            }),
          )
          .parse(document)
          .filter((row) => row.key === scope.documentKey);
        if (matches.length > 1) return json({ error: "ambiguous" }, 409);
        return familySpecAsset(url, undefined, matches[0]?.projectHome);
      }
      // No key names no document, so no project home: the spec resolves from the member homes alone.
      return familySpecAsset(url, undefined, undefined);
    }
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
    if (declared.id === "capabilities.act") {
      const { capabilityAct } = options;
      if (!capabilityAct)
        return json(actRefusal("capability.unavailable", "The act resolver is unavailable."));
      const parsed = peRoutes["capabilities.act"].body.safeParse(await body());
      if (!parsed.success)
        return json({ error: "Invalid Do request", diagnostics: parsed.error.issues }, 400);
      return capabilityActResponse(
        await actCapability(parsed.data, caller, {
          ...capabilityAct,
          postRevit: (id, target, commandId, caller) =>
            catalogCommandContext.run(`route:${declared.id}`, () =>
              capabilityAct.postRevit(id, target, commandId, caller, invocation.requestId),
            ),
          tool: (route) => {
            const builtin = appRouteByKey(route);
            return builtin
              ? builtin.key === route && isDoToolRoute(builtin)
                ? { address: builtin.path }
                : undefined
              : work.admittedRoutes().find((entry) => entry.key === route);
          },
          open: async ({ route, document, fields, identity }, sent, principal) => {
            const builtin = appRouteByKey(route);
            const path =
              builtin?.path ?? work.admittedRoutes().find((entry) => entry.key === route)?.address;
            if (!path) return actRefusal("capability.unavailable", "This tool is unavailable.");
            if (sent.surface === "revit-strip" && builtin && !appRouteMount(path, "revit-pane"))
              return actRefusal(
                "capability.no-surface",
                "This tool is unavailable in the Revit pane.",
              );
            const facing = routeFacingSchema.optional().parse(sent.input?.facing);
            const result = await openPlace(
              identity,
              route,
              document,
              fields,
              principal.kind === "pea" || principal.kind === "page" ? principal.kind : "typed",
              principal.kind === "pea" ? { thread: principal.thread, facing } : undefined,
            );
            if (!result.ok)
              return actRefusal(result.reason ?? "capability.open-failed", result.error);
            return {
              kind: "opened",
              place: result.place,
              revision: result.revision,
              href: `${path}?place=${result.place.id}`,
            };
          },
        }),
      );
    }
    if (method === "GET" && declared.id === "capabilities.find") {
      if (!options.capabilityCatalog) return json({ error: "no capability catalog" }, 503);
      const scope = workKey(url, "", "read");
      if (scope instanceof Response) return scope;
      try {
        const parsed = capabilityFindQuerySchema.safeParse(Object.fromEntries(url.searchParams));
        if (!parsed.success)
          return json({ error: "Invalid catalog filters", diagnostics: parsed.error.issues }, 400);
        const { session, target, sdk, ...filters } = parsed.data;
        const nativeSession = pageCatalogSession(caller);
        const selected = {
          bridgeSessionId: nativeSession ?? session,
          documentKey: target,
          session: sdk === undefined ? undefined : sdkSessionSelectionSchema.parse(JSON.parse(sdk)),
        };
        const revalidate = Boolean(
          session &&
          target &&
          /(?:^|,)\s*no-cache\s*(?:,|$)/i.test(request.headers.get("cache-control") ?? ""),
        );
        const ribbon =
          filters.kind === "revit" ||
          (!filters.kind && doCapabilityKindOf(filters.key ?? "") === "revit");
        if (ribbon || filters.actions) {
          const matching = await options.capabilityCatalog.search(
            selected,
            ribbon ? "revit" : "actions",
            revalidate,
          );
          return json({
            ...matching,
            capabilities: findCapabilities(matching.capabilities, filters),
          });
        }
        const read = await options.capabilityCatalog.read(selected, revalidate);
        const catalog = nativeSession
          ? {
              ...read,
              recents: [],
              machine: {
                ...read.machine,
                revit: {
                  ...read.machine.revit,
                  sessions:
                    read.machine.revit.sessions?.filter(
                      ({ attachment }) => attachment?.session === nativeSession,
                    ) ?? null,
                  unclassifiedAttachments: read.machine.revit.unclassifiedAttachments.filter(
                    ({ session }) => session === nativeSession,
                  ),
                },
              },
            }
          : read;
        // Open and recent documents are rows too, so every door's one search finds them to mention.
        const capabilities = [
          ...catalog.capabilities,
          ...documentRows(catalog),
          ...recentRows(catalog),
        ];
        return json({
          ...catalog,
          capabilities: Object.keys(filters).length
            ? findCapabilities(capabilities, filters)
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
          const { facts, browserSessionId } = parsed.data;
          for (const { body } of facts)
            if (body.kind === "diagnostic" && body.navigation)
              options.navigationLog?.(body.navigation, {
                browserSessionId,
                requestId: invocation.requestId,
              });
          await telemetry.diagnostics(
            {
              ...parsed.data,
              facts: facts.filter(
                ({ body }) => body.kind !== "diagnostic" || body.code !== "navigation",
              ),
            },
            request.headers.get("x-pe-web-build"),
          );
          return json({ accepted: true });
        } catch {
          return json({ error: "Diagnostic receipt persistence failed" }, 503);
        }
      }
      if (declared.id === "feedback.deliver") {
        const id = z.uuid().safeParse(declared.params.id);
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

    // One channel for every route that leases a view (`leasesView`): builtin or registered opt-in.
    const { route, instance } = declared.params;
    if (route && declared.id.startsWith("view.") && views.leasesView(route)) {
      const conversation = (thread: string | null) =>
        thread === "self" ? callerThread(caller) : thread;
      if (declared.id === "view.open") {
        const parsed = routeViewOpenSchema.safeParse(await body());
        if (!parsed.success)
          return json({ ok: false, error: `invalid ${route} open command` }, 400);
        const thread = conversation(parsed.data.thread);
        if (!thread) return json({ ok: false, error: "A conversation is required" }, 400);
        if (caller.kind === "pea" && caller.thread !== thread)
          return json(
            { ok: false, error: "A Pea context may only open a tool for its own conversation" },
            403,
          );
        // The host opens the Place itself (open-place) and answers with it: no window is needed.
        const view = views.admission(route);
        const fields = view && viewOpenFields(view, parsed.data.subject);
        if (!fields?.ok)
          return json(
            { ok: false, error: fields?.error ?? `${route} is not a registered view` },
            400,
          );
        const document = parsed.data.target
          ? documentKeySchema.safeParse(parsed.data.target).data
          : null;
        if (document === undefined)
          return json({ ok: false, error: `not a document key: ${parsed.data.target}` }, 400);
        const { requestId, hostStart, ticket } = parsed.data;
        const result = await openPlace(
          { requestId, hostStart, ticket },
          route,
          document,
          fields.fields,
          caller.kind === "pea" ? "pea" : "typed",
          { thread, facing: parsed.data.facing },
        );
        if (!result.ok) {
          const { status, ...refusal } = result;
          return json(refusal, status);
        }
        return json({ ok: true, place: result.place });
      }
      if (declared.id === "view.mount") {
        const parsed = peRoutes["view.mount"].body.safeParse(await body());
        return parsed.success && parsed.data.route === route
          ? json(views.mount(parsed.data))
          : json({ error: `invalid ${route} mount` }, 400);
      }
      if (declared.id === "view.publish") {
        const parsed = routeViewSchema.safeParse(await body());
        if (!parsed.success || parsed.data.route !== route)
          return json({ error: `invalid ${route} view` }, 400);
        const result = views.publish(parsed.data);
        if ("revision" in result) return json(result);
        return result.expired
          ? Response.json(result, { status: 410, headers: { [REFUSAL_HEADER]: "view.expired" } })
          : json(result, 409);
      }
      if (declared.id === "view.get") {
        const thread = conversation(url.searchParams.get("thread"));
        if (!thread) return json({ error: "thread required" }, 400);
        if (caller.kind === "pea" && caller.thread !== thread)
          return json(
            { error: "A Pea context may only read a view for its own conversation" },
            403,
          );
        const result = views.mounts.select(
          thread,
          route,
          url.searchParams.get("instance") ?? undefined,
        );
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
      if (declared.id === "view.set") {
        const parsed = routeViewSetSchema.safeParse(await body());
        if (!parsed.success)
          return json({ ok: false, error: `invalid ${route} view command` }, 400);
        const thread = conversation(parsed.data.thread);
        if (!thread) return json({ ok: false, error: "A conversation is required" }, 400);
        if (caller.kind === "pea" && caller.thread !== thread)
          return json(
            { ok: false, error: "A Pea context may only move a view for its own conversation" },
            403,
          );
        if (!shell) return json({ ok: false, error: "Shell state unavailable" }, 503);
        const keys = views.settable(route) ?? [];
        const named = Object.keys(parsed.data.patch);
        if (!named.length || named.some((key) => !keys.includes(key)))
          return json({ ok: false, error: `patch names keys Pea may not set on ${route}` }, 400);
        const place = shell.place(parsed.data.place);
        if (place?.route !== route)
          return json({ ok: false, error: `no open ${route} Place ${parsed.data.place}` }, 409);
        // Pea's patch is made now, on the document the Place is on (PlaceStore.tla, YouEdit).
        const result = await shell.answer({
          kind: "patch-place",
          reads: {},
          id: place.id,
          on: place.document,
          basis: shell.journal(),
          patch: parsed.data.patch,
          at: new Date().toISOString(),
        });
        return result.kind === "place-saved"
          ? json({ ok: true, place: result.place })
          : json({ ok: false, ...placeRefusal(result) }, 409);
      }
      if (declared.id === "view.remove" && instance) {
        const ok = views.remove(route, instance, url.searchParams.get("mountEpoch"));
        return json({ ok }, ok ? 200 : 409);
      }
    }

    // Discovery is unscoped; every document read or write names one Work key.
    if (declared.id.startsWith("work.")) {
      // Door 9: the author is the host-minted caller, never the path. Reads are free.
      if (declared.id === "work.list") return json(work.list());
      if (declared.id === "work.get" && route) {
        const scope = workKey(url, route, "read");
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
      const write = writes[declared.id];
      if (write && route && caller.kind !== "human" && caller.kind !== "pea")
        return Response.json(
          {
            ok: false,
            kind: "error",
            error:
              caller.kind === "page"
                ? `page.use-page-door: Pages act through /pages/<slug>/act, not /pe/route-state.`
                : caller.kind === "external-mcp"
                  ? "External MCP devices act on documents, not on shared Work."
                  : "context.missing: Refused at /pe/route-state: no caller context. Anonymous loopback calls are read-only; run this from Pea, the web app, or a Page.",
            refusal: {
              code:
                caller.kind === "page"
                  ? "page.use-page-door"
                  : caller.kind === "external-mcp"
                    ? "grant.context-cannot-hold"
                    : "context.missing",
              door: url.pathname,
              reason:
                caller.kind === "page"
                  ? "Pages act through /pages/<slug>/act."
                  : caller.kind === "external-mcp"
                    ? "External MCP devices act on documents, not on shared Work."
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
        const scope = workKey(url, route, "write");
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
    agentSettings: options.agentSettings,
  };
}

/**
 * A request names a workspace with `?work=<id>` or document Work with `?target=<DocumentKey>`.
 * A request with neither names host-only Work.
 */
function workKey(url: URL, route: string, shape: "read" | "write"): WorkKey | Response {
  const invalid = (error: string) =>
    json(shape === "read" ? { error } : { ok: false, kind: "error", error, hint: error }, 400);
  const query = (key: string) => url.searchParams.get(key);
  if (query("open") !== null) return invalid("Expected a document key");
  const work = query("work")?.trim();
  const target = query("target");
  if (work) {
    if (target || work.length > 200) return invalid("Provide exactly one Work key");
    return bindWork(route, null, work);
  }
  if (target === null) return bindWork(route, null);
  const parsed = documentKeySchema.safeParse(target);
  return parsed.success ? bindWork(route, parsed.data) : invalid("Expected a document key");
}

/**
 * The host-owned `/pe/*` surface over one bridge (or none): T3 sessions with their Pe-owned pointers, and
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
  const revisions = new Map<string, Map<string, StoredMember>>();
  const latest = new Map<string, StoredMember>();
  let snapshot: CapabilityContent | undefined;
  let building: Promise<CapabilityContent> | undefined;
  /** A change signal arrived since the last rebuild began. */
  let stale = true;
  let closed = false;
  let bootstrapProblem: string | undefined;
  let admitted: readonly AdmittedPackage[] = [];
  // One rebuild at a time; a signal during it runs one more, and only the last one's members are
  // kept. Readers keep the last snapshot, and `changed` tells the catalog a new one landed
  // (stale-while-revalidate, toolbar-20261130).
  const refresh = (): Promise<CapabilityContent> =>
    (building ??= (async () => {
      try {
        await lifecycle.ready;
        let next: Awaited<ReturnType<typeof build>>;
        do {
          stale = false;
          next = await build();
        } while (stale && !closed);
        latest.clear();
        for (const [key, value] of next.members) remember(key, value);
        rememberScratchPages(next.scratchPages);
        publish(next.content);
        return next.content;
      } catch (error) {
        const problem = { state: "unknown" as const, reason: message(error) };
        const failed: CapabilityContent = {
          packages: [],
          skills: [],
          pages: [],
          diagnostics: [],
          sources: { packages: problem, skills: problem, pages: problem },
        };
        publish(failed);
        return failed;
      } finally {
        building = undefined;
      }
    })());
  const publish = (content: CapabilityContent) => {
    const replaced = snapshot !== undefined;
    snapshot = content;
    if (replaced && !closed) options.changed?.();
  };
  // A change signal. Member bytes must be fresh, so a Pod key reads its folder again until the
  // rebuild lands; the lists keep serving. Nothing rebuilds before the first read asks.
  const revalidate = () => {
    if (closed) return;
    stale = true;
    latest.clear();
    if (!snapshot) return;
    const { pods, podProblems: _podProblems, ...inventory } = projectInventory();
    const checkingPages = { state: "unknown", reason: "Checking Pages again." } as const;
    const keys = new Set(["product", "skills", "pages", ...pods.map((pod) => pod.id)]);
    // Inventory settles independently, even if a prior Page or skill rebuild is still reading.
    publish({
      ...snapshot,
      ...inventory,
      skills: snapshot.skills.filter((row) => keys.has(row.package.id)),
      pages: snapshot.pages
        ?.filter((row) => !row.package || keys.has(row.package.id))
        .map((row) => ({ ...row, availability: checkingPages })),
      sources: {
        ...snapshot.sources,
        ...inventory.sources,
        pages: checkingPages,
      },
    });
    void refresh();
  };
  let personalSkills: string | undefined;
  let scratchPages: string | undefined;
  const scanPersonal = async () => {
    const [skills, pages] = await Promise.all([
      signature(() => skillSignature(homeRoot())),
      signature(() => pageSignature(pagesRoots())),
    ]);
    const different = skills !== personalSkills || pages !== scratchPages;
    personalSkills = skills;
    scratchPages = pages;
    return (
      different ||
      snapshot?.sources?.skills?.state === "unknown" ||
      (!building && snapshot?.sources?.pages?.state === "unknown")
    );
  };
  const lifecycle = createPackageLifecycle({
    machine: options.decisionsMachine,
    packages: options.packages,
    changed: revalidate,
    scanPersonal,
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
      revalidate();
    })
    .catch((error) => {
      if (bootstrapStop.signal.aborted) return;
      bootstrapProblem = `Shipped Pods unavailable: ${String(error)}`;
      revalidate();
    });
  const remember = (key: string, value: StoredMember) => {
    let versions = revisions.get(key);
    if (!versions) revisions.set(key, (versions = new Map()));
    if (!versions.has(value.sha256)) versions.set(value.sha256, value);
    if (versions.size > 4) versions.delete(versions.keys().next().value!);
    latest.set(key, value);
  };
  const rememberScratchPages = (pages: readonly PageDescriptor[]) => {
    for (const page of pages)
      if (page.pod === null && page.key && page.openUrl)
        remember(page.key, { bytes: page.entry.bytes, sha256: page.entry.sha256 });
  };
  const globalPodProblems = () => {
    const outcome = lifecycle.listingOutcome();
    return [
      ...(outcome.state === "unknown" ? [outcome.reason] : []),
      ...(bootstrapProblem ? [bootstrapProblem] : []),
      ...packageReadProblems(lifecycle.listing()),
    ];
  };
  const scopedInventory = async (pointer?: string | null) => {
    await contentRootsReady(pointer);
    await lifecycle.ready;
    if (!pointer) return { pods: lifecycle.packages(), errors: globalPodProblems() };
    const roots = productPodsRoots(pointer);
    const project = projectPodsRoot(pointer);
    const listing = await (options.packages ?? listPackages)({ podsRoots: roots });
    const projectIds = project
      ? listing.packages
          .filter((pod) => resolve(dirname(pod.directory)) === resolve(project))
          .map((pod) => pod.id)
      : [];
    return {
      pods: await activePackages(listing.packages, roots, projectIds, lifecycle),
      errors: packageReadProblems(listing),
    };
  };
  async function collectPages(pods: readonly AdmittedPackage[], roots: readonly string[]) {
    if (!options.pages) return readPages(pods, roots);
    try {
      return { rows: await options.pages(pods), errors: [] as string[] };
    } catch (error) {
      return { rows: [], errors: [message(error)] };
    }
  }
  function projectInventory() {
    const listing = lifecycle.listing();
    admitted = lifecycle.packages();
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
          ...(c.mode ? { mode: c.mode } : {}),
        })),
      }),
    );
    const podProblems = globalPodProblems();
    const packageNotices = [
      ...podProblems,
      ...listing.packages.flatMap((p) =>
        p.diagnostics.map((d) => `${p.id}/${d.path}: ${d.message}`),
      ),
      ...lifecycle
        .inventory()
        .filter((p) => p.status !== "active")
        .map((p) => `${p.id}: ${p.status}${p.error ? `: ${p.error}` : ""}`),
    ];
    const packageStatus = sourceStatus(packageNotices, podProblems.length > 0);
    const scriptIcons = new Map(
      admitted.flatMap((pod) =>
        pod.contributions
          .filter((row) => row.kind === "script" && row.icon)
          .map((row) => [row.key, scriptCapabilityIcon(pod, row)] as const),
      ),
    );
    return {
      pods: admitted,
      podProblems,
      packages,
      scriptIcons,
      sources: { packages: packageStatus },
    };
  }
  async function build() {
    const userHome = homeRoot();
    const { pods, podProblems, ...inventory } = projectInventory();
    const stage = ({ sources, ...part }: Partial<CapabilityContent>) => {
      if (snapshot && !stale && !closed)
        publish({ ...snapshot, ...part, sources: { ...snapshot.sources, ...sources } });
    };
    const [pages, skills] = await Promise.all([
      collectPages(pods, pagesRoots()).then(({ rows, errors }) => {
        const { descriptors, diagnostics } = projectPages(rows);
        const part = {
          pages: pageCapabilityRows(descriptors),
          diagnostics,
          sources: { pages: pageStatus(podProblems, errors) },
        };
        stage(part);
        return { ...part, descriptors };
      }),
      readSkills().then(({ skills, notices, problem }) => {
        const part = {
          skills,
          sources: { skills: problem ? sourceStatus([problem], true) : sourceStatus(notices) },
        };
        stage(part);
        return part;
      }),
    ]);
    async function readSkills() {
      const builtins = lifecycle.skills();
      try {
        if (!userHome) throw new ContentHomeUnavailable();
        const packagedSkills = pods.flatMap((pod) =>
          pod.diagnostics.some((d) => d.severity === "error")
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
          builtins,
        );
        return { ...publication, problem: undefined };
      } catch (error) {
        return { skills: builtins, notices: [], problem: message(error) };
      }
    }
    // Kept only if this is the rebuild that lands; a member read meanwhile reads its Pod again.
    const members: [string, StoredMember][] = [];
    for (const pod of pods) {
      if (pod.diagnostics.some((d) => d.severity === "error")) continue;
      const frozen = pod.contributions.some((c) => c.kind === "script")
        ? await capturePackage(pod)
        : undefined;
      for (const member of pod.members) {
        const value = { bytes: member.bytes, sha256: member.sha256 };
        members.push([
          contributionKey({ kind: "member", packageId: pod.id, path: member.path }),
          value,
        ]);
        for (const c of pod.contributions.filter((c) => c.memberPath === member.path))
          members.push([
            c.key,
            {
              ...value,
              folder: pod.folder,
              ...(c.kind === "script"
                ? { sha256: scriptSourceRevision(pod.members), sourceBundle: frozen!.sourceBundle }
                : {}),
            },
          ]);
      }
    }
    for (const skill of skills.skills) {
      const entry = skill.files.find((f) => f.path === "SKILL.md")!;
      members.push([
        skill.key,
        { bytes: entry.bytes, sha256: entry.sha256, content: skill.content },
      ]);
    }
    const content: CapabilityContent = {
      ...inventory,
      skills: skills.skills,
      pages: pages.pages,
      diagnostics: pages.diagnostics,
      sources: { ...inventory.sources, ...pages.sources, ...skills.sources },
    };
    return { content, members, scratchPages: pages.descriptors };
  }
  return {
    lifecycle,
    close: async () => {
      // Optional first-run imports never hold host shutdown. Their owner checks the signal
      // before publishing more home bytes; an uncancellable read may finish without publishing.
      bootstrapStop.abort();
      closed = true;
      await lifecycle.close();
      // A rebuild writes skill projections; it finishes before the host's state goes away.
      await building?.catch(() => {});
    },
    /** The last snapshot at once; only the first read waits for a rebuild. */
    read: () => {
      if (!snapshot) return refresh();
      return Promise.resolve(snapshot);
    },
    /** A snapshot that includes every change signalled so far: a write awaits its own effect. */
    settled: () => (stale || building || !snapshot ? refresh() : Promise.resolve(snapshot)),
    /** Fresh Page descriptors use exactly the homes visible from the selected target. */
    pages: async (pointer?: string | null, fresh = false) => {
      if (!pointer && !fresh) {
        const current = snapshot ?? (await refresh());
        return { rows: current.pages ?? [], status: current.sources?.pages ?? sourceStatus([]) };
      }
      const { pods, errors } = await scopedInventory(pointer).catch((error) => ({
        pods: [],
        errors: [message(error)],
      }));
      const result = await collectPages(pods, pointer ? productPagesRoots(pointer) : pagesRoots());
      rememberScratchPages(result.rows);
      return {
        rows: pageCapabilityRows(result.rows),
        status: pageStatus(errors, result.errors),
      };
    },
    scopedPackages: async (pointer?: string | null) => (await scopedInventory(pointer)).pods,
    member: async (key: string, sha256?: string) => {
      const ref = parseContributionKey(key);
      // The catalog serves its last snapshot. A named Pod read validates its own bytes and every
      // identity now; explicit hashes still name retained immutable revisions of that member.
      if (ref && (admitted.some((pod) => pod.id === ref.packageId) || !latest.has(key))) {
        const listing = await (options.packages ?? listPackages)({ packageId: ref.packageId });
        const [pod, ...duplicates] = listing.packages.filter((pod) => pod.id === ref.packageId);
        if (!pod || duplicates.length) return undefined;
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
        const value = { bytes: member.bytes, sha256: member.sha256 };
        const fresh: StoredMember =
          ref.kind === "script"
            ? {
                ...value,
                folder: pod.folder,
                sha256: scriptSourceRevision(pod.members),
                sourceBundle: (await capturePackage(pod)).sourceBundle,
              }
            : ref.kind === "page"
              ? { ...value, folder: pod.folder }
              : value;
        remember(key, fresh);
        if (!sha256) return memberValue(fresh);
      }
      const found = latest.has(key)
        ? sha256
          ? revisions.get(key)?.get(sha256)
          : latest.get(key)
        : undefined;
      return found && memberValue(found);
    },
  };
}

/** A remembered member keeps its bytes; text and base64 are built for the one member read. */
type StoredMember = { bytes: Uint8Array; sha256: string; content?: string } & Record<
  string,
  unknown
>;
const memberValue = ({ bytes, content, ...value }: StoredMember) => ({
  ...value,
  content: content ?? new TextDecoder().decode(bytes),
  bytesBase64: Buffer.from(bytes).toString("base64"),
});

const sourceStatus = (notices: string[], unknown = false) =>
  unknown
    ? { state: "unknown" as const, reason: notices.join("; ") }
    : { state: "ready" as const, ...(notices.length ? { reason: notices.join("; ") } : {}) };

const pageStatus = (podErrors: string[], pageErrors: string[]) =>
  sourceStatus([...podErrors, ...pageErrors], podErrors.length + pageErrors.length > 0);

function packageReadProblems(listing: PackageListing): string[] {
  return [
    ...listing.unreadable.map(({ folder, message }) => `${folder}: ${message}`),
    ...(listing.unknownHomes ?? [])
      .filter((home) => !listing.unreadable.some(({ folder }) => folder === home))
      .map((home) => `${home}: Pod discovery unavailable`),
  ];
}

const signature = (read: () => Promise<unknown>) =>
  Promise.resolve()
    .then(read)
    .then(
      (value) => JSON.stringify(["ready", value]),
      (error) => JSON.stringify(["unknown", message(error)]),
    );

async function skillSignature(home: string | undefined) {
  if (!home) throw new ContentHomeUnavailable();
  const files = [];
  for (const name of await personalSkillDirectories(home)) {
    try {
      const { members, diagnostics } = await captureDirectory(join(home, "Skills", name));
      files.push([name, members.map((file) => [file.path, file.sha256]), diagnostics]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return files;
}

async function pageSignature(roots: readonly string[]) {
  const pages = [];
  for (const root of roots)
    for (const folder of (await scratchPageFolders(root)).sort()) {
      const path = join(root, folder, "index.html");
      try {
        pages.push([
          path,
          createHash("sha256")
            .update(await readFile(path))
            .digest("hex"),
        ]);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  return pages;
}

async function readPages(pods: readonly AdmittedPackage[], roots: readonly string[]) {
  const results = await Promise.allSettled([
    scratchPageDescriptors(roots),
    packagePageDescriptors(pods),
  ]);
  return {
    rows: results.flatMap((result) => (result.status === "fulfilled" ? result.value : [])),
    errors: results.flatMap((result) =>
      result.status === "rejected" ? [message(result.reason)] : [],
    ),
  };
}

function projectPages(allDescriptors: readonly PageDescriptor[]) {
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
  return { descriptors, diagnostics };
}

/** The exporter a route needs but its composition did not provide; reading it is a wiring fault. */
const missingTelemetry = (): ReceiptExporter => {
  throw Error("Receipt export is unavailable: provide ReceiptExport.");
};
const telemetryOf = (options: { telemetry?: ReceiptExporter }) =>
  options.telemetry ?? missingTelemetry();

const settingsRefusals = {
  "invalid-act": [400, "Invalid agent settings change."],
  "invalid-field": [400, "This setting does not accept that value."],
  "missing-instance": [409, "The provider instance is unavailable."],
  "missing-program": [409, "The executable is missing. Choose its path in Settings."],
} as const;

const settingsResponse = Effect.fn("AgentSettingsDoor.respond")(function* (
  request: HttpServerRequest.HttpServerRequest,
  read: boolean,
  door?: AgentSettingsDoor["Service"],
) {
  if (!door)
    return read
      ? HttpServerResponse.jsonUnsafe(null)
      : HttpServerResponse.jsonUnsafe(
          { error: "Agent settings are unavailable." },
          { status: 503 },
        );
  const result = read
    ? door.read()
    : request.json.pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(agentSettingsActSchema, { onExcessProperty: "error" }),
        ),
        Effect.mapError(() => new AgentSettingsRefusal({ problem: "invalid-act" })),
        Effect.flatMap(door.act),
      );
  return yield* result.pipe(
    Effect.map((snapshot) => HttpServerResponse.jsonUnsafe(snapshot)),
    Effect.catchTags({
      AgentSettingsRefusal: ({ problem }) => {
        const [status, error] = settingsRefusals[problem];
        return Effect.succeed(HttpServerResponse.jsonUnsafe({ error }, { status }));
      },
      SettingsWriteTimeout: ({ stage }) =>
        Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            {
              error:
                stage === "waiting"
                  ? "Settings are still being saved. Try again shortly."
                  : "The settings request timed out. Check the current setting and try again.",
            },
            { status: stage === "waiting" ? 409 : 504 },
          ),
        ),
      GatewaySaveDeadline: ({ committed }) =>
        Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            {
              error: committed
                ? "New gateway setting saved. Setup checks are pending."
                : "The save timed out. The previous gateway setting was kept.",
            },
            { status: 504 },
          ),
        ),
      // Sidecar errors can include config or credential values. Keep the HTTP response fixed.
      AgentSettingsUnavailable: ({ offline }) =>
        Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            offline
              ? { error: "Agent settings are unavailable." }
              : { error: "The engine could not complete the settings request." },
            { status: offline ? 503 : 502 },
          ),
        ),
    }),
  );
});

/** Same declared Pe doors, with request-local source ports and no surrounding live services. */
export const addPeHttpRoutes = (
  router: HttpRouter.HttpRouter,
  handlers: Readonly<
    Record<
      string,
      (request: Request, context: Context.Context<RequestIdentityKey>) => Promise<Response>
    >
  >,
  inputs?: HostInputContext["Service"],
  agentSettings?: AgentSettingsDoor["Service"],
  engine?: SessionEnginePort,
) =>
  Effect.gen(function* () {
    for (const route of Object.values(peRoutes)) {
      const handle = handlers[route.owner];
      if (!handle) continue;
      const { id, method, path } = requirePeMount(
        route.method,
        route.path,
        peMountKind(route.method, route.path),
      );
      yield* router.add(method, path, (request) =>
        Effect.gen(function* () {
          const context = yield* Effect.context<RequestIdentityKey>();
          if (
            request.headers["x-pe-history-point"] &&
            ![...graphRouteIds, "features.get", "capabilities.list"].includes(id)
          )
            return yield* new InvalidRead({
              message: "needs live Revit",
              status: 409,
              problem: "history.read-only",
            });
          const denied = historicalPeRefusal(inputs, request.method, id);
          if (denied) return yield* denied;
          if (id.startsWith("agent-session.")) return yield* sessionDoor(engine, id);
          if (id === "agent-settings.get" || id === "agent-settings.act") {
            const response = yield* settingsResponse(
              request,
              id === "agent-settings.get",
              agentSettings,
            );
            return inputs
              ? HttpServerResponse.setHeader(response, "x-pe-source", JSON.stringify(inputs.source))
              : response;
          }
          let failure: import("@pe/host-internal/request-contracts").DoorFailure | undefined;
          const response = yield* HttpEffect.fromWebHandler((web) =>
            servePeRoute(web, (req) =>
              handle(req, context).catch((error) => {
                if (error instanceof StateUnavailable)
                  return json({ error: "Could not read saved state. Try again shortly." }, 503);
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

export const peOwnerHandler =
  (routes: ReturnType<typeof createPeRoutes>, invocation?: PeInvocationFactory) =>
  async (request: Request, context: Context.Context<RequestIdentityKey>) => {
    const ports = await invocation?.(context, request, routes.observe);
    let result: { response: Response } | { error: unknown };
    try {
      result = {
        response: await routes.fetch(request, {
          ...ports,
          requestId: Context.get(context, RequestIdentity).requestId,
        }),
      };
    } catch (error) {
      result = { error };
    }
    await ports?.finish?.(result);
    if ("error" in result) throw result.error;
    return result.response;
  };

export const addCapabilityIconRoutes = (
  router: HttpRouter.HttpRouter,
  routes: ReturnType<typeof createPeRoutes>,
) =>
  Effect.gen(function* () {
    for (const path of ["/pe/pod-icons/*", "/pe/revit-command-icons/:asset"] as const) {
      const mount = requireHostMount("GET", path, "File");
      yield* router.add(
        mount.method,
        mount.path,
        HttpEffect.fromWebHandler((request) => routes.fetch(request)),
      );
    }
  });

export const peCoreRoutes = (
  routes: ReturnType<typeof createPeRoutes>,
  invocation: PeInvocationFactory,
  inputs?: HostInputContext["Service"],
) =>
  HttpRouter.use((router) =>
    addPeHttpRoutes(
      router,
      { pe: peOwnerHandler(routes, invocation) },
      inputs,
      routes.agentSettings,
    ),
  ).pipe(Layer.provide(httpProblems));

export const recordedPeRoutes = (
  work: HostWork,
  invocation: PeInvocationFactory,
  inputs: HostInputContext["Service"],
): ReturnType<typeof peCoreRoutes> =>
  peCoreRoutes(
    createPeRoutes({ inputs, workspace: work.workspace, registrations: work.registrations }),
    invocation,
    inputs,
  );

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
