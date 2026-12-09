import type { NavigationReceipt, RouteFacing } from "@pe/agent-contracts";
import {
  bindWork,
  capabilityFindQuerySchema,
  doCapabilityKindOf,
  documentKeySchema,
  documentRows,
  findCapabilities,
  hostAuthoredRefusal,
  workKeySchema as mountedWorkKeySchema,
  parseContributionKey,
  readingKey,
  recentRows,
  routeOf,
  routeViewOpenSchema,
  routeViewSchema,
  routeViewSetSchema,
  sdkSessionSelectionSchema,
  shellRefusalText,
  viewOpenFields,
  type Caller,
  type DocumentKey,
  type JsonValue,
  type PlaceOpenIdentity,
  type ShellActResult,
  type TurnElementNamesObservation,
  type TurnElementNamesRequest,
  type WorkKey,
} from "@pe/agent-contracts";
import { StateUnavailable } from "@pe/host-contracts/kinds";
import { resourceReadingSchema } from "@pe/mcps/product-contracts";
import type { ShellDomain } from "../../../packages/agent-contracts/src/shell-state.ts";
import { homesStatus, writeHomesConfig } from "./content-roots.ts";
import { workCallerRefusal } from "./control.ts";
import { settingsResponse } from "./engine-agent-settings-response.ts";
import type { SessionEnginePort } from "./engine/background.ts";
import { sessionDoor } from "./engine/host.ts";
import type { ShellState } from "./shell-state.ts";

import {
  appRouteByKey,
  appRouteMount,
  isDoToolRoute,
  routeFacingSchema,
} from "@pe/agent-contracts";
import { httpRoutes as peRoutes } from "@pe/agent-contracts/pe-api";
import { hostDescriptor } from "@pe/host-contracts/host-descriptor";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import { normalizePeError } from "@pe/host-contracts/pe-api";
import { catalogCommandContext } from "@pe/host-internal/catalog-command-context";
import type { RequestIdentity as RequestIdentityKey } from "@pe/host-internal/request-contracts";
import { RequestIdentity } from "@pe/host-internal/request-identity";
import { type CapabilityCatalogSource } from "@pe/mcps";
import { matchPeRoute, servePeRoute } from "@pe/mcps/product-catalog";
import {
  Demand,
  observeResources,
  resourceResponse,
  resourceSnapshot,
  RouteWorkspace,
  updateResourceSubscriptions,
  ViewDeliveryBroker,
  type ResourceObserver,
  type RouteDocumentStore,
  type RouteWorkspaceRegistration,
} from "@pe/runtime";
import { Context, Effect, Layer } from "effect";
import { HttpEffect, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { alignBootstrap } from "./bootstrap.ts";
import { actCapability, actRefusal, type CapabilityActPorts } from "./capability-act.ts";
import {
  callerThread,
  currentCaller,
  pageCatalogSession,
  REFUSAL_HEADER,
  refusalHeaders,
  workActorOf,
  workAuthorOf,
} from "./control.ts";
import { familySpecAsset } from "./family-spec.ts";
import { resolveHostVersion } from "./host-lifecycle.ts";
import { hostOwnership } from "./host-ownership.ts";
import { httpProblems, isDoorFailure } from "./http-problems.ts";
import { HostInputContext } from "./input-context.ts";

import { InvalidRead } from "@pe/host-internal/read-errors";
import type { TimelineReceipts } from "@pe/runtime";
import type { ActionJournal } from "./action-journal.ts";
import {
  graphRouteIds,
  peMountKind,
  requireHostMount,
  requirePeMount,
} from "./command-registry.ts";
import { type AgentSettingsDoor } from "./engine/agent-settings.ts";
import { readThreadWork, resumeWork, type NavigationSources } from "./navigation.ts";
import { podIconResponse, type AdmittedPackage } from "./packages.ts";
import { PackageDiscoveryExceeded } from "./pod-capture.ts";
import type { PeaSessionPort } from "./reads/shell-timeline.ts";
import { hostTimeline, timelineReceipts } from "./reads/work-timeline.ts";
import { type AgentReportContext, type ReceiptExporter } from "./receipt-export.ts";
import { readSessionScope } from "./sdk-session.ts";
import { documentRowSchema, type DocumentRow } from "./session-inventory.ts";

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
  /** The newest `host_fact.seq`, which `work.get` returns beside the Work (`/feed?after=<seq>`). */
  seq?: () => number;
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

/** The host doors for typed route Work, readings, and discovery. */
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
    source: NavigationReceipt["source"],
    show?: { thread: string; facing?: RouteFacing },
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
  type WriteInput = { scope: WorkKey; route: string; by: "pea" | "human"; caller: Caller };
  const prepareWrite =
    <T>(
      schema: z.ZodType<T>,
      hint: string,
      run: (input: WriteInput, write: T) => Promise<unknown>,
    ) =>
    (body: unknown) => {
      const parsed = schema.safeParse(body);
      if (parsed.success)
        return { ok: true as const, run: (input: WriteInput) => run(input, parsed.data) };
      const issue = parsed.error.issues[0];
      const field = issue?.path
        .map((key) => (typeof key === "number" ? `[${key}]` : `.${String(key)}`))
        .join("")
        .replace(/^\./, "");
      const error = `invalid body at ${field || "the body"}: ${issue?.message ?? "Invalid value"}`;
      return { ok: false as const, response: json({ ok: false, kind: "error", error, hint }, 400) };
    };
  const writes: ReadonlyMap<string, ReturnType<typeof prepareWrite>> = new Map([
    [
      "work.apply",
      prepareWrite(
        applyBody,
        "expected { patches, expectedRevision, press, kind? }",
        ({ scope, route, caller }, write) => {
          // A host-authored Work (findings, ADR 0035 rule 9) has no generic door: its spec names the one command.
          const hostAuthored = hostAuthoredRefusal(work.spec(route));
          if (hostAuthored) throw Error(hostAuthored);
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
      ),
    ],
    [
      "work.history",
      prepareWrite(
        historyBody,
        "expected { direction: undo | redo, works, expected }: read work.timeline and send back its undo or redo",
        ({ by, caller }, write) =>
          hostTimeline(work, receiptsNow, async () =>
            z.array(documentRowSchema).parse((await options.navigation?.documents()) ?? []),
          ).step(write, caller, by),
      ),
    ],
  ]);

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
          // Read before the Work: a commit between the two reads is then a fact after `seq`, which
          // `/feed?after=<seq>` delivers, never one the reader's cursor has already passed.
          const seq = options.seq?.();
          // Direct inspection compositions have no read graph. HTTP composition supplies invocation.work.
          const view = await (invocation.work
            ? work.view(scope, route, invocation.work)
            : work.viewUncaptured(scope, route));
          return view
            ? json(seq === undefined ? view : { ...view, seq })
            : json({ error: `unknown route '${route}'` }, 404);
        } catch (error) {
          if (isDoorFailure(error)) throw error;
          return json({ error: message(error) }, 403);
        }
      }
      const write = writes.get(declared.id);
      const callerRefusal = write && route ? workCallerRefusal(caller, url.pathname) : undefined;
      if (callerRefusal) return callerRefusal;
      if (write && route) {
        const by = workAuthorOf(caller);
        const scope = workKey(url, route, "write");
        if (scope instanceof Response) return scope;
        const parsed = write(await body());
        if (!parsed.ok) return parsed.response;
        try {
          return json(await parsed.run({ scope, route, by, caller }));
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

const missingTelemetry = (): ReceiptExporter => {
  throw Error("Receipt export is unavailable: provide ReceiptExport.");
};
const telemetryOf = (options: { telemetry?: ReceiptExporter }) =>
  options.telemetry ?? missingTelemetry();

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
