import type { NavigationReceipt, RouteFacing } from "@pe/host-contracts/agent";
import {
  appRouteByKey,
  appRouteMount,
  bindWork,
  capabilityFindQuerySchema,
  doCapabilityKindOf,
  documentKeySchema,
  documentRows,
  findCapabilities,
  hostAuthoredRefusal,
  isDoToolRoute,
  workKeySchema as mountedWorkKeySchema,
  parseContributionKey,
  readingKey,
  recentRows,
  routeAddress,
  routeFacingSchema,
  routeOf,
  routeViewOpenSchema,
  routeViewSetSchema,
  sdkSessionSelectionSchema,
  shellRefusalText,
  viewOpenFields,
  viewRoute,
  type Caller,
  type DocumentKey,
  type JsonValue,
  type PlaceOpenIdentity,
  type ShellActResult,
  type TurnElementNamesObservation,
  type TurnElementNamesRequest,
  type WorkKey,
} from "@pe/host-contracts/agent";
import { httpRoutes as peRoutes } from "@pe/host-contracts/agent/pe-api";
import { hostDescriptor } from "@pe/host-contracts/host-descriptor";
import { StateUnavailable } from "@pe/host-contracts/kinds";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import {
  normalizePeError,
  peProblem,
  serveDeclaredRoute,
  threadPresenceSchema,
  type DeclaredPeRoute,
  type ParsedPeInput,
  type ThreadPresence,
} from "@pe/host-contracts/pe-api";
import { catalogCommandContext } from "@pe/host-internal/catalog-command-context";
import { InvalidRead } from "@pe/host-internal/read-errors";
import type {
  DoorFailure,
  RequestIdentity as RequestIdentityKey,
} from "@pe/host-internal/request-contracts";
import { RequestIdentity } from "@pe/host-internal/request-identity";
import { type CapabilityCatalogSource } from "@pe/mcps";
import { matchPeRoute } from "@pe/mcps/product-catalog";
import { resourceReadingSchema } from "@pe/mcps/product-contracts";
import {
  Demand,
  RouteWorkspace,
  type RouteDocumentStore,
  type RouteWorkspaceRegistration,
  type TimelineReceipts,
} from "@pe/runtime";
import { Context, Effect, Layer } from "effect";
import { HttpEffect, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { ShellDomain } from "../../../packages/host-contracts/src/agent/shell-state.ts";
import type { ActionJournal } from "./action-journal.ts";
import { apertureStatus, saveApertureGateway } from "./aperture-gateway.ts";
import { alignBootstrap } from "./bootstrap.ts";
import { actCapability, actRefusal, type CapabilityActPorts } from "./capability-act.ts";
import {
  graphRouteIds,
  peMountKind,
  requireHostMount,
  requirePeMount,
} from "./command-registry.ts";
import { homesStatus, writeHomesConfig } from "./content-roots.ts";
import {
  callerThread,
  currentCaller,
  pageCatalogSession,
  refusalHeaders,
  workActorOf,
  workAuthorOf,
  workCallerRefusal,
} from "./control.ts";
import { familySpecAsset } from "./family-spec.ts";
import { resolveHostVersion } from "./host-lifecycle.ts";
import { hostOwnership } from "./host-ownership.ts";
import { httpProblems, isDoorFailure } from "./http-problems.ts";
import { HostInputContext } from "./input-context.ts";
import { readThreadWork, type NavigationSources } from "./navigation.ts";
import { podIconResponse, type AdmittedPackage } from "./packages.ts";
import { PackageDiscoveryExceeded } from "./pod-capture.ts";
import type { PeaSessionPort } from "./reads/shell-timeline.ts";
import { hostTimeline, timelineReceipts } from "./reads/work-timeline.ts";
import { type ReceiptExporter } from "./receipt-export.ts";
import {
  observeResources,
  readOneShotResource,
  resourceSnapshot,
  type ResourceObserver,
} from "./resource-adapters.ts";
import { readSessionScope } from "./sdk-session.ts";
import { documentRowSchema, type DocumentRow } from "./session-inventory.ts";
import type { ShellState } from "./shell-state.ts";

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
    receipt: NavigationReceipt,
    join?: { browserSessionId?: string; requestId?: string },
  ) => void;
  readGraph?: (request: unknown) => Promise<unknown>;
  noticesPresence?: (caller: string, presence: ThreadPresence) => void;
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

export type PeMatchedRoute = {
  readonly id: string;
  readonly route: DeclaredPeRoute;
  readonly params: Record<string, string>;
  readonly input: ParsedPeInput;
};

export type PeInvocationFactory = (
  context: Context.Context<RequestIdentityKey>,
  request: Request,
  fallback: ResourceObserver,
  matched: PeMatchedRoute,
) => Promise<PeRouteInvocation>;

export type PeOwnerRouteHandler = (
  request: Request,
  context: Context.Context<RequestIdentityKey>,
  matched: PeMatchedRoute,
) => Promise<Response>;

const json = (value: unknown, status = 200) => Response.json(value, { status });
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const readJsonBody = (request: Request) =>
  request.json().catch((error) => {
    console.error("pe-routes: asynchronous operation failed", error);
    return null;
  });

const RECORDED_PE_ROUTES = new Set([
  ...graphRouteIds,
  "work.get",
  "work.list",
  "reading.get",
  "features.get",
]);
const HISTORICAL_PE_ROUTES = new Set([...graphRouteIds, "features.get", "capabilities.list"]);

const historicalPeRefusal = (
  inputs: HostInputContext["Service"] | undefined,
  method: string,
  id: string,
) => {
  if (inputs?.lane.kind !== "recording") return null;
  if (!RECORDED_PE_ROUTES.has(id))
    return method === "GET"
      ? new InvalidRead({
          message: "Recording does not cover this route owner",
          status: 409,
          problem: "recording.coverage",
        })
      : inputs.check({ kind: "work", verb: "edit" });
  return id.startsWith("work.") ? inputs.check({ kind: "input", input: "work" }) : null;
};

/** A Place act's refusal, in words Pea and a person can act on. */
const placeRefusal = (result: ShellActResult) =>
  result.kind !== "refused"
    ? { error: `unexpected ${result.kind}` }
    : { reason: result.reason, error: shellRefusalText(result.reason) };

const telemetryOf = (options: { telemetry?: ReceiptExporter }): ReceiptExporter => {
  if (!options.telemetry) throw Error("Receipt export is unavailable: provide ReceiptExport.");
  return options.telemetry;
};

type RouteContext = {
  readonly id: string;
  readonly params: Record<string, string>;
  readonly request: Request;
  readonly url: URL;
  readonly caller: Caller;
  readonly invocation: PeRouteInvocation;
};

type RouteHandler = (ctx: RouteContext) => Promise<Response> | Response;

/** The host doors for typed route Work, readings, and discovery. */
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
    const result = await shell.answer({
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
    });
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
      ? { ok: true as const, place: result.place, revision: result.bases }
      : { ok: false as const, status: 409, ...placeRefusal(result) };
  }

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
        const key = readingKey(request);
        publish(
          frame.outcome.kind === "failure"
            ? { kind: "failure", key, error: frame.outcome.error }
            : { kind: "snapshot", key, value: frame.outcome.value },
        );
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
  const observe: ResourceObserver = options.markReadings
    ? options.markReadings(resources)
    : resources;

  // Read at each use: a composition without a journal fails closed there, not at construction.
  const receiptsNow: TimelineReceipts =
    options.timelineReceipts ??
    (() => timelineReceipts(options.journal ?? telemetryOf(options).journal));

  const runWorkWrite =
    <T>(
      schema: z.ZodType<T>,
      hint: string,
      run: (
        input: { scope: WorkKey; route: string; by: "pea" | "human"; caller: Caller },
        write: T,
      ) => Promise<unknown>,
    ): RouteHandler =>
    async ({ params, url, request, caller }) => {
      const route = params.route;
      if (!route) return json({ error: `No route ${request.method} ${url.pathname}` }, 404);
      const callerRefusal = workCallerRefusal(caller, url.pathname);
      if (callerRefusal) return callerRefusal;
      const scope = workKey(url, route, "write");
      if (scope instanceof Response) return scope;
      const parsed = schema.safeParse(await readJsonBody(request));
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const field = issue?.path
          .map((key) => (typeof key === "number" ? `[${key}]` : `.${String(key)}`))
          .join("")
          .replace(/^\./, "");
        const error = `invalid body at ${field || "the body"}: ${issue?.message ?? "Invalid value"}`;
        return json({ ok: false, kind: "error", error, hint }, 400);
      }
      try {
        return json(await run({ scope, route, by: workAuthorOf(caller), caller }, parsed.data));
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
    };

  const humanTelemetry =
    (run: (ctx: RouteContext, telemetry: ReceiptExporter) => Promise<Response>): RouteHandler =>
    async (ctx) => {
      if (ctx.caller.kind !== "human")
        return Response.json(
          { error: "human.only: Feedback and browser diagnostics require a human caller." },
          { status: 403, headers: refusalHeaders("human.only") },
        );
      return run(ctx, telemetryOf(options));
    };

  const leasedView =
    (
      run: (
        ctx: RouteContext,
        route: string,
        leased: NonNullable<ReturnType<typeof viewRoute>>,
        conversation: (thread: string | null) => string | null,
      ) => Promise<Response> | Response,
    ): RouteHandler =>
    (ctx) => {
      const route = ctx.params.route;
      const leased = route ? viewRoute(route, null) : null;
      if (!route || !leased)
        return json({ error: `No route ${ctx.request.method} ${ctx.url.pathname}` }, 404);
      return run(ctx, route, leased, (thread) =>
        thread === "self" ? callerThread(ctx.caller) : thread,
      );
    };

  const graphHandler: RouteHandler = async ({ request, invocation }) => {
    const read = invocation.readGraph ?? options.readGraph;
    return read
      ? json(await read(await request.json()))
      : json({ error: "Host read graph is unavailable" }, 503);
  };

  const routeHandlers: Record<string, RouteHandler> = {
    ...Object.fromEntries(graphRouteIds.map((id) => [id, graphHandler])),

    "space.scene-artifact": async ({ params }) => {
      const id = params.id!;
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
    },

    "places.get": () => {
      if (!shell) return json({ error: "Shell state unavailable" }, 503);
      const { outcome } = shell.read().Places;
      return outcome.kind === "success"
        ? Response.json(
            { ...outcome.value, ...shell.issuePlaceTicket() },
            { headers: { "cache-control": "no-store" } },
          )
        : json({ error: outcome.error }, 503);
    },

    "places.put": async ({ request }) => {
      if (!shell) return json({ error: "Shell state unavailable" }, 503);
      try {
        return json(await shell.answer(peRoutes["places.put"].body.parse(await request.json())));
      } catch (error) {
        if (error instanceof StateUnavailable)
          return json({ error: "Could not read your saved tabs. Trying again." }, 503);
        throw error;
      }
    },

    "homes.get": async () => {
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
    },

    "homes.put": async ({ request }) => {
      const body = await request.json();
      try {
        return json(await writeHomesConfig(body));
      } catch (error) {
        if (error instanceof StateUnavailable)
          return json(
            { error: "Could not read your saved content homes. Try again shortly." },
            503,
          );
        return json({ error: { code: "homes.refused", message: message(error) } }, 400);
      }
    },

    "aperture.get": async () => {
      const saved = await apertureStatus();
      return "refused" in saved
        ? json({ error: { code: "aperture.refused", message: saved.message } }, saved.status)
        : json(saved);
    },

    "aperture.put": async ({ request }) => {
      const saved = await saveApertureGateway(await request.json().catch(() => null));
      return "refused" in saved
        ? json({ error: { code: "aperture.refused", message: saved.message } }, saved.status)
        : json(saved);
    },

    "notices.presence": async ({ params, request, url }) => {
      if (!options.noticesPresence || params.caller === undefined)
        return json({ error: `No route ${request.method} ${url.pathname}` }, 404);
      const presence = threadPresenceSchema.safeParse(await request.json().catch(() => null));
      if (!presence.success) return json({ error: "Invalid presence" }, 400);
      options.noticesPresence(params.caller, presence.data);
      return json({ ok: true });
    },

    "features.get": () =>
      Response.json(hostDescriptor(resolveHostVersion()), {
        headers: options.inputs
          ? { "x-pe-source": JSON.stringify(options.inputs.source) }
          : undefined,
      }),

    "machine.bootstrap": async ({ request, caller }) =>
      json(await alignBootstrap(await request.json(), caller, telemetryOf(options).journal)),

    "family.spec": async ({ request, url }) => {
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
    },

    "contributions.read": async ({ url }) => {
      const key = url.searchParams.get("key") ?? "";
      if (!parseContributionKey(key))
        return json({ error: "Expected a canonical contribution key" }, 400);
      try {
        const value = await options.contributionRead?.(
          key,
          url.searchParams.get("sha256") ?? undefined,
        );
        return value
          ? json(value)
          : json(
              { error: "Admitted contribution revision unavailable; rediscover before reading." },
              409,
            );
      } catch (error) {
        if (error instanceof PackageDiscoveryExceeded)
          return json({ code: error.code, error: error.message, message: error.message }, 503);
        throw error;
      }
    },

    "thread-work.get": async () => {
      try {
        return json(await readThreadWork(work, options.navigation));
      } catch (error) {
        return json({ error: message(error) }, 502);
      }
    },

    "turn.element-names": async ({ request }) => {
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
    },

    "capabilities.act": async ({ id, request, caller, invocation }) => {
      const { capabilityAct } = options;
      if (!capabilityAct)
        return json(actRefusal("capability.unavailable", "The act resolver is unavailable."));
      const parsed = peRoutes["capabilities.act"].body.safeParse(await readJsonBody(request));
      if (!parsed.success)
        return json({ error: "Invalid Do request", diagnostics: parsed.error.issues }, 400);
      const outcome = await actCapability(parsed.data, caller, {
        ...capabilityAct,
        postRevit: (actionId, target, commandId, actCaller) =>
          catalogCommandContext.run(`route:${id}`, () =>
            capabilityAct.postRevit(actionId, target, commandId, actCaller, invocation.requestId),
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
      });
      return outcome.kind === "refused" && outcome.code === "pod.discovery.exceeded"
        ? json({ ...outcome, notDispatched: true }, 503)
        : json(outcome);
    },

    "capabilities.find": async ({ request, url, caller }) => {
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
                    ({ session: s }) => s === nativeSession,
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
    },

    "reading.get": async ({ request, invocation }) => {
      const parsed = resourceReadingSchema.safeParse(await readJsonBody(request));
      if (!parsed.success) return json({ ok: false, error: "Invalid reading request" }, 400);
      const outcome = await readOneShotResource(
        invocation.observe ?? observe,
        parsed.data,
        request.signal,
      );
      return json(outcome, outcome.ok ? 200 : 502);
    },

    // Agent feedback (owner ruling 2026-10-14): any admitted caller may file; the host stamps it.
    "agent-feedback.submit": async ({ request, caller }) => {
      const parsed = peRoutes["agent-feedback.submit"].body.safeParse(await readJsonBody(request));
      if (!parsed.success) return json({ error: "invalid agent feedback" }, 400);
      const run = caller.kind === "pea" ? caller.run : undefined;
      try {
        return json(
          await telemetryOf(options).submitAgentFeedback(
            parsed.data,
            caller.kind,
            callerThread(caller),
            run ? { turnId: run.turn, provider: null, model: null } : null,
          ),
        );
      } catch {
        return json({ error: "Agent feedback could not be kept locally" }, 503);
      }
    },

    "diagnostics.submit": humanTelemetry(async ({ request, invocation }, telemetry) => {
      const parsed = peRoutes["diagnostics.submit"].body.safeParse(await readJsonBody(request));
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
    }),

    "feedback.deliver": humanTelemetry(async ({ params }, telemetry) => {
      const id = z.uuid().safeParse(params.id);
      if (!id.success) return json({ error: "invalid feedback id" }, 400);
      const result = await telemetry.deliverFeedback(id.data);
      return result ? json(result) : json({ error: "Feedback receipt unavailable" }, 404);
    }),

    "feedback.submit": humanTelemetry(async ({ request }, telemetry) => {
      const parsed = peRoutes["feedback.submit"].body.safeParse(await readJsonBody(request));
      if (!parsed.success) return json({ error: "invalid feedback" }, 400);
      try {
        return json(
          await telemetry.submitFeedback(parsed.data, request.headers.get("x-pe-web-build")),
        );
      } catch {
        return json({ error: "Feedback could not be kept locally" }, 503);
      }
    }),

    "view.open": leasedView(async ({ request, caller }, route, leased, conversation) => {
      const parsed = routeViewOpenSchema.safeParse(await readJsonBody(request));
      if (!parsed.success) return json({ ok: false, error: `invalid ${route} open command` }, 400);
      const thread = conversation(parsed.data.thread);
      if (!thread) return json({ ok: false, error: "A conversation is required" }, 400);
      if (caller.kind === "pea" && caller.thread !== thread)
        return json(
          { ok: false, error: "A Pea context may only open a tool for its own conversation" },
          403,
        );
      const fields = viewOpenFields(leased, parsed.data.subject);
      if (!fields.ok) return json({ ok: false, error: fields.error }, 400);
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
    }),

    "view.get": leasedView(async ({ url, caller, invocation }, route, _leased, conversation) => {
      const thread = conversation(url.searchParams.get("thread"));
      if (!thread) return json({ error: "thread required" }, 400);
      if (caller.kind === "pea" && caller.thread !== thread)
        return json({ error: "A Pea context may only read a view for its own conversation" }, 403);
      const places = shell?.read().Places.outcome;
      const openPlaceRow =
        places?.kind === "success" && Array.isArray(places.value?.places)
          ? places.value.places.find((p) => p.route === route)
          : undefined;
      if (!openPlaceRow) return json({ ok: false, error: "view unavailable", instances: [] }, 409);
      const mounted = mountedWorkKeySchema.safeParse(openPlaceRow.work);
      const mountedWork =
        mounted.success && mounted.data.route === route
          ? await (invocation.work
              ? work.view(mounted.data, route, invocation.work)
              : work.viewUncaptured(mounted.data, route))
          : null;
      return json({
        route,
        thread,
        instance: openPlaceRow.id,
        surface: "route",
        page: openPlaceRow.fields,
        context: { document: openPlaceRow.document, work: openPlaceRow.work },
        facts: {},
        ...(mountedWork ? { work: mountedWork } : {}),
      });
    }),

    "view.set": leasedView(async ({ request, caller }, route, leased, conversation) => {
      const parsed = routeViewSetSchema.safeParse(await readJsonBody(request));
      if (!parsed.success) return json({ ok: false, error: `invalid ${route} view command` }, 400);
      const thread = conversation(parsed.data.thread);
      if (!thread) return json({ ok: false, error: "A conversation is required" }, 400);
      if (caller.kind === "pea" && caller.thread !== thread)
        return json(
          { ok: false, error: "A Pea context may only move a view for its own conversation" },
          403,
        );
      if (!shell) return json({ ok: false, error: "Shell state unavailable" }, 503);
      const keys = leased.builtin
        ? Object.keys(routeAddress(leased.builtin).agent.fields.shape)
        : [];
      const named = Object.keys(parsed.data.patch);
      if (!named.length || named.some((key) => !keys.includes(key)))
        return json({ ok: false, error: `patch names keys Pea may not set on ${route}` }, 400);
      const place = shell.place(parsed.data.place);
      if (place?.route !== route)
        return json({ ok: false, error: `no open ${route} Place ${parsed.data.place}` }, 409);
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
    }),

    "work.list": () => json(work.list()),

    "work.get": async ({ params, url, invocation }) => {
      const route = params.route!;
      const scope = workKey(url, route, "read");
      if (scope instanceof Response) return scope;
      try {
        // Read before the Work: a commit between the two reads is then a fact after `seq`, which
        // `/feed?after=<seq>` delivers, never one the reader's cursor has already passed.
        const seq = options.seq?.();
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
    },

    "work.apply": runWorkWrite(
      peRoutes["work.apply"].body,
      "expected { patches, expectedRevision, press, kind? }",
      ({ scope, route, caller }, write) => {
        const hostAuthored = hostAuthoredRefusal(work.spec(route));
        if (hostAuthored) throw Error(hostAuthored);
        return work.write(
          scope,
          route,
          workActorOf(caller),
          write,
          write.kind === "restore" ? receiptsNow : undefined,
        );
      },
    ),

    "work.history": runWorkWrite(
      peRoutes["work.history"].body,
      "expected { direction: undo | redo, works, expected }: read work.timeline and send back its undo or redo",
      ({ by, caller }, write) =>
        hostTimeline(work, receiptsNow, async () =>
          z.array(documentRowSchema).parse((await options.navigation?.documents()) ?? []),
        ).step(write, caller, by),
    ),
  };

  async function icon(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname.startsWith("/pe/pod-icons/"))
      return options.podIconPackages
        ? podIconResponse(
            url.pathname,
            await options.podIconPackages(readSessionScope(Object.fromEntries(request.headers))),
          )
        : new Response(null, { status: 404 });
    if (request.method === "GET" && url.pathname.startsWith("/pe/revit-command-icons/")) {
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
    return new Response(null, { status: 404 });
  }

  /** Direct dispatch by already-matched `(id, params)` — zero path re-matching. */
  async function dispatch(
    id: string,
    params: Record<string, string>,
    request: Request,
    invocation: PeRouteInvocation = {},
  ): Promise<Response> {
    const handler = routeHandlers[id];
    const url = new URL(request.url);
    if (!handler) return json({ error: `No route ${request.method} ${url.pathname}` }, 404);
    const denied = historicalPeRefusal(options.inputs, request.method, id);
    if (denied) throw denied;
    return handler({ id, params, request, url, caller: currentCaller(), invocation });
  }

  /** Direct Request entrypoint for unit tests and non-router callers. */
  async function fetch(request: Request, invocation: PeRouteInvocation = {}): Promise<Response> {
    const url = new URL(request.url);
    if (
      request.method === "GET" &&
      (url.pathname.startsWith("/pe/pod-icons/") ||
        url.pathname.startsWith("/pe/revit-command-icons/"))
    )
      return icon(request);
    const checked = matchPeRouteChecked(request.method, url.pathname);
    if (!checked.ok) return invalidParamEncoding();
    const declared = checked.match;
    if (!declared || declared.route.owner !== "pe") return json({ error: "Unknown Pe route" }, 404);
    return dispatch(declared.id, declared.params, request, invocation);
  }

  return {
    workspace: work,
    observe,
    icon,
    dispatch,
    fetch,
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

/** Marks error responses already normalized by `addPeHttpRoutes` so `peApiErrorsLayer` skips rebuild. */
const normalizedPeResponses = new WeakSet<HttpServerResponse.HttpServerResponse>();

/** Single-pass Effect `HttpRouter` registration for every declared Pe door. */
export const addPeHttpRoutes = (
  router: HttpRouter.HttpRouter,
  handlers: Readonly<Record<string, PeOwnerRouteHandler>>,
  inputs?: HostInputContext["Service"],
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
          const rawParams = yield* HttpRouter.params;
          if (request.headers["x-pe-history-point"] && !HISTORICAL_PE_ROUTES.has(id))
            return yield* new InvalidRead({
              message: "needs live Revit",
              status: 409,
              problem: "history.read-only",
            });
          const denied = historicalPeRefusal(inputs, request.method, id);
          if (denied) return yield* denied;
          let failure: DoorFailure | undefined;
          const response = yield* HttpEffect.fromWebHandler((web) =>
            serveDeclaredRoute(id, route, rawParams, web, (req, params, input) =>
              handle(req, context, { id, route, params, input }).catch((error) => {
                if (error instanceof StateUnavailable)
                  return json({ error: "Could not read saved state. Try again shortly." }, 503);
                if (!isDoorFailure(error)) throw error;
                // Return the typed failure to the surrounding Effect so `httpProblems` retains its status/evidence.
                failure = error;
                return new Response(null, { status: error.status });
              }),
            ).then((res) => {
              if (inputs) res.headers.set("x-pe-source", JSON.stringify(inputs.source));
              return res;
            }),
          );
          if (failure) return yield* Effect.fail(failure);
          if (response.status >= 400) normalizedPeResponses.add(response);
          return response;
        }),
      );
    }
  });

export const peOwnerHandler =
  (
    routes: ReturnType<typeof createPeRoutes>,
    invocation?: PeInvocationFactory,
  ): PeOwnerRouteHandler =>
  async (request, context, matched) => {
    const ports = await invocation?.(context, request, routes.observe, matched);
    let result: { response: Response } | { error: unknown };
    try {
      result = {
        response: await routes.dispatch(matched.id, matched.params, request, {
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
        HttpEffect.fromWebHandler((request) => routes.icon(request)),
      );
    }
  });

export const peCoreRoutes = (
  routes: ReturnType<typeof createPeRoutes>,
  invocation: PeInvocationFactory,
  inputs?: HostInputContext["Service"],
) =>
  HttpRouter.use((router) =>
    addPeHttpRoutes(router, { pe: peOwnerHandler(routes, invocation) }, inputs),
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

const invalidParamEncoding = () =>
  peProblem(400, "route.input", "Invalid route parameter encoding");

function isRouteNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "HttpServerError" &&
    "reason" in error &&
    typeof error.reason === "object" &&
    error.reason !== null &&
    "_tag" in error.reason &&
    error.reason._tag === "RouteNotFound"
  );
}

function matchPeRouteChecked(method: string, path: string) {
  try {
    return { ok: true as const, match: matchPeRoute(method, path) };
  } catch (error) {
    if (error instanceof URIError) return { ok: false as const };
    throw error;
  }
}

/** One error-envelope boundary for errors produced outside `addPeHttpRoutes` (identity, `httpProblems`, non-Pe owners). */
export const peApiErrorsLayer = HttpRouter.middleware(
  (handler) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const path = new URL(request.originalUrl, "http://host").pathname;
      const outcome = yield* Effect.result(handler);
      if (outcome._tag === "Failure") {
        // Effect's HttpRouter turns malformed percent-encoding in :param segments into RouteNotFound.
        // Only inspect RouteNotFound here so unrelated typed failures are never masked as 400.
        if (isRouteNotFound(outcome.failure) && !matchPeRouteChecked(request.method, path).ok)
          return HttpServerResponse.fromWeb(invalidParamEncoding());
        return yield* Effect.fail(outcome.failure);
      }
      const response = outcome.success;
      if (response.status < 400 || normalizedPeResponses.has(response)) return response;
      const checked = matchPeRouteChecked(request.method, path);
      if (!checked.ok || !checked.match) return response;
      return HttpServerResponse.fromWeb(
        yield* Effect.promise(() => normalizePeError(HttpServerResponse.toWeb(response))),
      );
    }),
  { global: true },
);
