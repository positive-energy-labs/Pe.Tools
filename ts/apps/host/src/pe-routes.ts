import type { NavigationReceipt, RouteFacing } from "@pe/host-contracts/agent";
import { fileHomes, type FileHomes } from "./file-homes.ts";
import {
  appRouteByKey,
  appRouteMount,
  bindWork,
  parseWorkKey,
  isFileWorkRoute,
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
  documentActTargetSchema,
  sdkSessionSelectionSchema,
  sdkSessionTargetSchema,
  shellRefusalText,
  viewOpenFields,
  viewRoute,
  workHandle,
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
import { StateUnavailable } from "@pe/host-contracts/node/kinds";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import {
  HOST_RPC_DOCUMENT_KEY_HEADER,
  HOST_RPC_SDK_SESSION_HEADER,
} from "@pe/host-contracts/contracts";
import {
  ActionJournal,
  CheckpointHistory,
  Refused,
  RequestIdentity,
  RunRegistry,
  unwrapStoredWork,
  writer,
  type RequestIdentityValue,
} from "@pe/host-core";
import {
  normalizePeError,
  peProblem,
  serveDeclaredRoute,
  type DeclaredPeRoute,
  type ParsedPeInput,
  type ThreadPresence,
} from "@pe/host-contracts/pe-api";
import { InvalidRead } from "@pe/host-internal/read-errors";
import type { DoorFailure } from "@pe/host-internal/request-contracts";
import type { CapabilityCatalogSource } from "@pe/product-catalog/node/capabilities";
import { matchPeRoute } from "@pe/product-catalog/catalog";
import {
  Demand,
  RouteWorkspace,
  type RouteDocumentStore,
  type RouteWorkspaceRegistration,
  type TimelineReceipts,
} from "@pe/runtime";
import { Context, Effect, Layer, Option } from "effect";
import { HttpEffect, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { ShellDomain } from "../../../packages/host-contracts/src/agent/shell-state.ts";
import { apertureStatus, saveApertureGateway } from "./aperture-gateway.ts";
import type { HomesServices } from "./home-apply.ts";
import { actCapability, actRefusal, type CapabilityActPorts } from "./capability-act.ts";
import {
  graphRouteIds,
  peMountKind,
  requireHostMount,
  requirePeMount,
} from "./command-registry.ts";
import { homesStatus, writeHomesConfig } from "./content-roots.ts";
import { refusalHeaders, workActorOf } from "./gateway-catalog.ts";
import { familySpecAsset } from "./family-spec.ts";
import type { ThreadPointerPort } from "./thread-pointers.ts";
import { resolveHostVersion } from "./host-lifecycle.ts";
import { httpProblems, isDoorFailure } from "./http-problems.ts";
import { readThreadWork, type NavigationSources } from "./navigation.ts";
import { podIconResponse, type AdmittedPackage } from "./packages.ts";
import { PackageDiscoveryExceeded } from "./pod-capture.ts";
import {
  observeResources,
  resourceSnapshot,
  type ResourceObserver,
} from "./reads/desktop-reads.ts";
import { localHistory } from "./reads/history-routes.ts";
import type { PeaSessionPort } from "./reads/shell-timeline.ts";
import { hostTimeline, timelineReceipts } from "./reads/work-timeline.ts";
import { type ReceiptExporter } from "./receipt-export.ts";
import { documentRowSchema, type DocumentRow } from "./session-inventory.ts";
import type { ShellState } from "./shell-state.ts";

type RequestContext = Context.Context<RequestIdentity | RunRegistry>;

const HOST_RPC_DOCUMENT_FENCE_HEADER = "x-pe-document-fence";

/** The document and SDK session a request's transport headers name (never its body). */
function readSessionScope(headers: Record<string, string | undefined>): HostSessionScope {
  const raw = headers[HOST_RPC_SDK_SESSION_HEADER];
  const key = headers[HOST_RPC_DOCUMENT_KEY_HEADER];
  const fence = headers[HOST_RPC_DOCUMENT_FENCE_HEADER];
  if (key !== undefined && !key) throw Error("Pass one document key");
  return {
    ...(key === undefined ? {} : { documentKey: decodeURIComponent(key) }),
    ...(fence === undefined
      ? {}
      : {
          documentFence: documentActTargetSchema.parse({
            key: key && decodeURIComponent(key),
            fence: JSON.parse(decodeURIComponent(fence)),
          }).fence,
        }),
    ...(raw === undefined ? {} : { session: sdkSessionTargetSchema.parse(JSON.parse(raw)) }),
  };
}

const callerThread = (caller: Caller) => (caller.kind === "pea" ? caller.thread : null);

/** A refusal as the door's 403/409 body, its dotted code in `x-pe-refusal`. */
const refusalResponse = (error: Refused) =>
  Response.json(
    { ok: false, kind: "error", error: error.message, refusal: { code: error.problem } },
    { status: error.status, headers: refusalHeaders(error.problem) },
  );

export interface HostWork {
  workspace: RouteWorkspace;
  registrations: readonly RouteWorkspaceRegistration[];
  /** Bound here to the thread service so the call route dispatches pointers into thread meta. */
  pointers?: ThreadPointerPort;
  /** Bound here to the engine's session views so the Timeline reads Pea runs from them. */
  peaSessions?: PeaSessionPort;
}

export interface PeRoutesOptions {
  shell?: ShellState;
  /** The core ActionJournal owner (for timeline receipts and bootstrap alignment). */
  journal?: ActionJournal["Service"];
  /** Runs a scoped route Effect (used for journal reads). */
  runRouteEffect?: <A, E>(work: Effect.Effect<A, E>) => Promise<A>;
  /** Aligns machine bootstrap through the core journal + read services. */
  alignBootstrap?: (
    raw: unknown,
    by: import("@pe/host-core").Writer,
    identity: RequestIdentityValue,
  ) => Promise<unknown>;
  /** The host's state root; scene artifacts are read from `<root>/cache/space-scenes`. */
  stateRoot?: string;
  /** The native session a Page's catalog reads are pinned to; the page door owns it. */
  pageCatalogSession?: (caller: Caller) => string | undefined;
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
  capabilityAct?: Pick<CapabilityActPorts, "hostBaseUrl" | "script" | "pages"> & {
    /** Posts a Revit command press under the pressing request's own identity (its `Writer`). */
    postRevit(
      id: string,
      target: Parameters<CapabilityActPorts["postRevit"]>[1],
      commandId: string,
      identity: RequestIdentityValue,
      parent?: string,
    ): ReturnType<CapabilityActPorts["postRevit"]>;
  };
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
  readGraph?: (
    request: unknown,
    headers?: Headers,
    identity?: RequestIdentityValue,
  ) => Promise<unknown>;
  noticesPresence?: (caller: string, presence: ThreadPresence) => void;
  homesServices?: Context.Context<HomesServices>;
}

export interface PeRouteInvocation {
  readonly requestId?: string;
  readonly readGraph?: (
    request: unknown,
    headers?: Headers,
    identity?: RequestIdentityValue,
  ) => Promise<unknown>;
  readonly document?: (key: DocumentKey) => Promise<DocumentRow>;
  readonly observe?: ResourceObserver;
  readonly closeResources?: () => void;
  readonly resourceOwner?: string | null;
  readonly work?: import("@pe/runtime").WorkReadContext;
  /** The identity the door admitted this request under (core `RequestIdentity`). */
  readonly identity?: RequestIdentityValue;
  /** This request's write admission: undefined when its `Writer` mints, else the refusal. */
  readonly admitWrite?: () => Promise<Response | undefined>;
  /** Mints a core `Writer` for this request, or returns a refusal Response. */
  readonly mintWriter?: () => Promise<
    | { readonly ok: true; readonly writer: import("@pe/host-core").Writer }
    | { readonly ok: false; readonly response: Response }
  >;
  readonly finish?: (result: { response: Response } | { error: unknown }) => Promise<void>;
}

type PeMatchedRoute = {
  readonly id: string;
  readonly route: DeclaredPeRoute;
  readonly params: Record<string, string>;
  readonly input: ParsedPeInput;
};

export type PeInvocationFactory = (
  context: RequestContext,
  request: Request,
  fallback: ResourceObserver,
  matched: PeMatchedRoute,
) => Promise<PeRouteInvocation>;

export type PeOwnerRouteHandler = (
  request: Request,
  context: RequestContext,
  matched: PeMatchedRoute,
) => Promise<Response>;

const json = (value: unknown, status = 200) => Response.json(value, { status });
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const HISTORICAL_PE_ROUTES = new Set([...graphRouteIds, "features.get", "capabilities.list"]);

/** A Place act's refusal, in words Pea and a person can act on. */
const placeRefusal = (result: ShellActResult) =>
  result.kind !== "refused"
    ? { error: `unexpected ${result.kind}` }
    : { reason: result.reason, error: shellRefusalText(result.reason) };

const telemetryOf = (options: { telemetry?: ReceiptExporter }): ReceiptExporter => {
  if (!options.telemetry) throw Error("Receipt export is unavailable: provide ReceiptExport.");
  return options.telemetry;
};

type RouteContext<B = unknown> = {
  readonly id: string;
  readonly params: Record<string, string>;
  /** The body `serveDeclaredRoute` already validated against this route's declared schema. */
  readonly body: B;
  readonly request: Request;
  readonly url: URL;
  readonly caller: Caller;
  readonly invocation: PeRouteInvocation;
};

type RouteHandler<B = unknown> = (ctx: RouteContext<B>) => Promise<Response> | Response;
type PeRouteId = keyof typeof peRoutes;
type DeclaredBody<K extends PeRouteId> = (typeof peRoutes)[K] extends {
  body: infer S extends z.ZodType;
}
  ? z.output<S>
  : unknown;
/** One handler per declared route id, typed by the body that route declares. */
type RouteHandlers = { [K in PeRouteId]?: RouteHandler<DeclaredBody<K>> };

/** The host doors for typed route Work, readings, and discovery. */
export function createPeRoutes(options: PeRoutesOptions) {
  const shell = options.shell;
  if (!options.workspace && !options.store)
    throw Error("Pe routes require their canonical workspace or live store");
  const work =
    options.workspace ??
    new RouteWorkspace({
      registrations: options.registrations,
      // No `publicationActor`: trusted publication needs an admitted caller, which only the
      // host's composed workspace has; this standalone one refuses publish (fails closed).
      store: options.store!,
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
  const resources = observeResources(work, (request, publish, after, identity) => {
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
      return options.observeHostResource?.(request, publish, after, identity) ?? (() => {});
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
    (() => {
      if (!options.journal) return Promise.resolve([]);
      // effect-edge: island, phase 5
      const run = options.runRouteEffect ?? ((eff) => Effect.runPromise(eff));
      return run(
        timelineReceipts(options.journal).pipe(
          Effect.provideService(RequestIdentity, {
            requestId: randomUUID(),
            caller: { kind: "human", via: "local" },
            readOnly: true,
          }),
        ),
      );
    });
  /** The open models, which resolve a `project:<id>` file home and a document's project root. */
  const openDocuments = async () =>
    z.array(documentRowSchema).parse((await options.navigation?.documents()) ?? []);
  // ponytail: route options carry no Pods root yet, so a `pod:` file resolves under the product's
  // Pods roots here while command admission uses the runtime's; pass it in with the composition.
  const homes = fileHomes(openDocuments);

  const runWorkWrite =
    <T>(
      run: (
        input: { scope: WorkKey; route: string; by: "pea" | "human"; caller: Caller },
        write: T,
      ) => Promise<unknown>,
    ): RouteHandler<T> =>
    async ({ params, url, request, caller, body, invocation }) => {
      const route = params.route;
      if (!route) return json({ error: `No route ${request.method} ${url.pathname}` }, 404);
      let by: "pea" | "human";
      try {
        by = workActorOf(caller).kind;
      } catch (error) {
        if (error instanceof Refused) return refusalResponse(error);
        throw error;
      }
      // A read-only identity, or a stopped or ended Pea run, writes no Work: no Writer, no write.
      const writeRefusal = invocation.admitWrite
        ? await invocation.admitWrite()
        : refusalResponse(
            new Refused({
              problem: "context.missing",
              status: 403,
              message: "No write admission.",
            }),
          );
      if (writeRefusal) return writeRefusal;
      const scope = await workKey(url, route, "write", homes);
      if (scope instanceof Response) return scope;
      try {
        return json(await run({ scope, route, by, caller }, body));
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
    <B>(
      run: (ctx: RouteContext<B>, telemetry: ReceiptExporter) => Promise<Response>,
    ): RouteHandler<B> =>
    async (ctx) => {
      if (ctx.caller.kind !== "human")
        return Response.json(
          { error: "human.only: Feedback and browser diagnostics require a human caller." },
          { status: 403, headers: refusalHeaders("human.only") },
        );
      return run(ctx, telemetryOf(options));
    };

  const leasedView =
    <B>(
      run: (
        ctx: RouteContext<B>,
        route: string,
        leased: NonNullable<ReturnType<typeof viewRoute>>,
        conversation: (thread: string | null) => string | null,
      ) => Promise<Response> | Response,
    ): RouteHandler<B> =>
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
      ? json(await read(await request.json(), request.headers, invocation.identity))
      : json({ error: "Host read graph is unavailable" }, 503);
  };

  const routeHandlers: RouteHandlers = {
    ...Object.fromEntries(graphRouteIds.map((id) => [id, graphHandler])),

    "space.scene-artifact": async ({ params }) => {
      const id = params.id!;
      if (!/^[a-f0-9]{64}$/.test(id)) return json({ error: "Invalid scene id" }, 400);
      if (!options.stateRoot) return json({ error: "Scene artifacts are unavailable" }, 503);
      try {
        const bytes = await readFile(
          join(options.stateRoot ?? "", "cache", "space-scenes", `${id}.bin`),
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

    "places.put": async ({ body }) => {
      if (!shell) return json({ error: "Shell state unavailable" }, 503);
      try {
        return json(await shell.answer(body));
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

    "aperture.put": async ({ request, invocation }) => {
      if (!options.homesServices || !invocation.identity) {
        return json(
          { error: { code: "aperture.refused", message: "Homes services are unavailable." } },
          503,
        );
      }
      const saved = await saveApertureGateway(
        await request.json().catch(() => null),
        options.homesServices,
        invocation.identity,
      );
      return "refused" in saved
        ? json({ error: { code: "aperture.refused", message: saved.message } }, saved.status)
        : json(saved);
    },

    "notices.presence": async ({ params, body, request, url }) => {
      if (!options.noticesPresence || params.caller === undefined)
        return json({ error: `No route ${request.method} ${url.pathname}` }, 404);
      options.noticesPresence(params.caller, body);
      return json({ ok: true });
    },

    "features.get": () => Response.json(hostDescriptor(resolveHostVersion())),

    "machine.bootstrap": async ({ request, invocation }) => {
      if (!options.alignBootstrap) return json({ error: "Action journal is unavailable" }, 503);
      const minted = invocation.mintWriter
        ? await invocation.mintWriter()
        : {
            ok: false as const,
            response: refusalResponse(
              new Refused({
                problem: "context.missing",
                status: 403,
                message: "No write admission.",
              }),
            ),
          };
      if (!minted.ok) return minted.response;
      return json(
        await options.alignBootstrap(await request.json(), minted.writer, invocation.identity!),
      );
    },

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

    "turn.element-names": async ({ body }) => {
      if (!options.turnElementNames)
        return json({ error: "Turn element names are unavailable" }, 503);
      try {
        return json(await options.turnElementNames(body));
      } catch (error) {
        return json({ error: message(error) }, 409);
      }
    },

    "capabilities.act": async ({ id, body, caller, invocation }) => {
      const { capabilityAct } = options;
      if (!capabilityAct)
        return json(actRefusal("capability.unavailable", "The act resolver is unavailable."));
      const outcome = await actCapability(body, caller, {
        ...capabilityAct,
        postRevit: (actionId, target, commandId) =>
          invocation.identity
            ? capabilityAct.postRevit(
                actionId,
                target,
                commandId,
                invocation.identity,
                invocation.requestId,
              )
            : Promise.reject(
                new Refused({
                  problem: "context.missing",
                  status: 403,
                  message: "A Revit command press needs its request's identity.",
                }),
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
      const target = url.searchParams.get("target");
      if (
        url.searchParams.has("open") ||
        (target !== null && !documentKeySchema.safeParse(target).success)
      )
        return json({ error: "Expected a document key" }, 400);
      try {
        const parsed = capabilityFindQuerySchema.safeParse(Object.fromEntries(url.searchParams));
        if (!parsed.success)
          return json({ error: "Invalid catalog filters", diagnostics: parsed.error.issues }, 400);
        const { session, target, sdk, ...filters } = parsed.data;
        const nativeSession = options.pageCatalogSession?.(caller);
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

    // Agent feedback (owner ruling 2026-10-14): any admitted caller may file; the host stamps it.
    "agent-feedback.submit": async ({ body, caller }) => {
      const run = caller.kind === "pea" ? caller.run : undefined;
      try {
        return json(
          await telemetryOf(options).submitAgentFeedback(
            body,
            caller.kind,
            callerThread(caller),
            run ? { turnId: run.turn, provider: null, model: null } : null,
          ),
        );
      } catch {
        return json({ error: "Agent feedback could not be kept locally" }, 503);
      }
    },

    "diagnostics.submit": humanTelemetry(async ({ body, request, invocation }, telemetry) => {
      try {
        const { facts, browserSessionId } = body;
        for (const { body } of facts)
          if (body.kind === "diagnostic" && body.navigation)
            options.navigationLog?.(body.navigation, {
              browserSessionId,
              requestId: invocation.requestId,
            });
        await telemetry.diagnostics(
          {
            ...body,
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

    "feedback.submit": humanTelemetry(async ({ body, request }, telemetry) => {
      try {
        return json(await telemetry.submitFeedback(body, request.headers.get("x-pe-web-build")));
      } catch {
        return json({ error: "Feedback could not be kept locally" }, 503);
      }
    }),

    "view.open": leasedView(async ({ body: open, caller }, route, leased, conversation) => {
      const thread = conversation(open.thread);
      if (!thread) return json({ ok: false, error: "A conversation is required" }, 400);
      if (caller.kind === "pea" && caller.thread !== thread)
        return json(
          { ok: false, error: "A Pea context may only open a tool for its own conversation" },
          403,
        );
      const fields = viewOpenFields(leased, open.subject);
      if (!fields.ok) return json({ ok: false, error: fields.error }, 400);
      const document = open.target ? documentKeySchema.safeParse(open.target).data : null;
      if (document === undefined)
        return json({ ok: false, error: `not a document key: ${open.target}` }, 400);
      const { requestId, hostStart, ticket } = open;
      const result = await openPlace(
        { requestId, hostStart, ticket },
        route,
        document,
        fields.fields,
        caller.kind === "pea" ? "pea" : "typed",
        { thread, facing: open.facing },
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

    "view.set": leasedView(async ({ body: set, caller }, route, leased, conversation) => {
      const thread = conversation(set.thread);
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
      const named = Object.keys(set.patch);
      if (!named.length || named.some((key) => !keys.includes(key)))
        return json({ ok: false, error: `patch names keys Pea may not set on ${route}` }, 400);
      const place = shell.place(set.place);
      if (place?.route !== route)
        return json({ ok: false, error: `no open ${route} Place ${set.place}` }, 409);
      const result = await shell.answer({
        kind: "patch-place",
        reads: {},
        id: place.id,
        on: place.document,
        basis: shell.journal(),
        patch: set.patch,
        at: new Date().toISOString(),
      });
      return result.kind === "place-saved"
        ? json({ ok: true, place: result.place })
        : json({ ok: false, ...placeRefusal(result) }, 409);
    }),

    "work.list": () => json(work.list()),

    "work.get": async ({ params, url, invocation }) => {
      const route = params.route!;
      const scope = await workKey(url, route, "read", homes);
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

    "work.apply": runWorkWrite(({ scope, route, caller }, write) => {
      const hostAuthored = hostAuthoredRefusal(work.spec(route));
      if (hostAuthored) throw Error(hostAuthored);
      return work.write(
        scope,
        route,
        workActorOf(caller),
        write,
        write.kind === "restore" ? receiptsNow : undefined,
      );
    }),

    "work.history": runWorkWrite(({ by, caller }, write) =>
      hostTimeline(work, receiptsNow, openDocuments).step(write, caller, by),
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
    { params, body }: Pick<ParsedPeInput, "params" | "body">,
    request: Request,
    invocation: PeRouteInvocation = {},
  ): Promise<Response> {
    // `serveDeclaredRoute` validated `body` against this id's declared schema before dispatch.
    const handler = routeHandlers[id as PeRouteId] as RouteHandler | undefined;
    const url = new URL(request.url);
    if (!handler) return json({ error: `No route ${request.method} ${url.pathname}` }, 404);
    const caller: Caller = invocation.identity?.caller ?? { kind: "anonymous" };
    return handler({ id, params, body, request, url, caller, invocation });
  }

  /** Direct Request entrypoint for unit tests: the same validate/dispatch/output-check path the router serves. */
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
    return serveDeclaredRoute(
      declared.id,
      declared.route,
      declared.params,
      request,
      (req, _, input) => dispatch(declared.id, input, req, invocation),
    );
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
 * A request names document Work with `?target=<DocumentKey>` or a file's Work with
 * `?file=<home>/<path>`; there is no other binding. A file binds only when its home resolves and
 * its path names the file with the casing it has on disk (`FileHomes.admit`).
 */
async function workKey(
  url: URL,
  route: string,
  shape: "read" | "write",
  homes: FileHomes,
): Promise<WorkKey | Response> {
  const invalid = (error: string, status = 400) =>
    json(shape === "read" ? { error } : { ok: false, kind: "error", error, hint: error }, status);
  const target = url.searchParams.get("target");
  const file = url.searchParams.get("file");
  if (
    url.searchParams.has("open") ||
    url.searchParams.has("work") ||
    (target === null) === (file === null)
  )
    return invalid("Provide exactly one of ?target=<document key> or ?file=<home>/<path>");
  if (file !== null) {
    const key = parseWorkKey(`file:${file}`);
    if (!key || key.binding !== "file" || key.route !== route)
      return invalid(`Expected a ${route} file address <home>/<path>`);
    const refusal = await homes.admit(key.file);
    return refusal ? invalid(refusal, 409) : key;
  }
  const parsed = documentKeySchema.safeParse(target);
  return parsed.success && !isFileWorkRoute(route)
    ? bindWork(route, parsed.data)
    : invalid("Expected a document key");
}

/** Marks error responses already normalized by `addPeHttpRoutes` so `peApiErrorsLayer` skips rebuild. */
const normalizedPeResponses = new WeakSet<HttpServerResponse.HttpServerResponse>();

/** Single-pass Effect `HttpRouter` registration for every declared Pe door. */
export const addPeHttpRoutes = (
  router: HttpRouter.HttpRouter,
  handlers: Readonly<Record<string, PeOwnerRouteHandler>>,
  history?: CheckpointHistory["Service"],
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
          const context = yield* Effect.context<RequestIdentity | RunRegistry>();
          const rawParams = yield* HttpRouter.params;
          const historyPoint = request.headers["x-pe-history-point"];
          if (historyPoint && !HISTORICAL_PE_ROUTES.has(id)) {
            const restorePoint = request.headers["x-pe-history-restore"];
            const resolveHistoricalWork = () =>
              Effect.gen(function* () {
                if (!history) {
                  return yield* new InvalidRead({
                    message: "needs live Revit",
                    status: 409,
                    problem: "history.read-only",
                  });
                }
                const identity = Context.get(context, RequestIdentity);
                yield* localHistory(identity.caller);
                const query = new URL(request.originalUrl, "http://host").searchParams;
                const requestedTarget =
                  !query.has("file") && !query.has("open") && !query.has("work")
                    ? documentKeySchema.safeParse(query.get("target")).data
                    : undefined;
                const requestedRoute = rawParams.route;
                const snapshot = yield* history.at(historyPoint);
                // H1: checkpoint document must match the requested document target.
                if (
                  !requestedTarget ||
                  Option.isNone(snapshot) ||
                  snapshot.value.point.document !== requestedTarget
                ) {
                  return yield* new InvalidRead({
                    message: "History checkpoint does not match the target document",
                    status: 409,
                    problem: "history.document-mismatch",
                  });
                }
                // H2: checkpoint must hold a document-bound Work entry for the requested route.
                const saved = requestedRoute
                  ? snapshot.value.work.find(
                      (entry) =>
                        entry.key.binding === "document" &&
                        entry.key.route === requestedRoute &&
                        entry.key.target === snapshot.value.point.document,
                    )
                  : undefined;
                if (!saved) {
                  return yield* new InvalidRead({
                    message: "History checkpoint holds no Work for this route",
                    status: 409,
                    problem: "history.document-mismatch",
                  });
                }
                return { requestedRoute: requestedRoute!, saved };
              });

            if (id === "work.get") {
              const { requestedRoute, saved } = yield* resolveHistoricalWork();
              // Viewing ?at= serves the checkpoint's recorded Work, NEVER live Work; only explicit
              // Restore opt-in (`x-pe-history-restore === x-pe-history-point`) reads live revision.
              if (restorePoint !== historyPoint) {
                const unwrapped = unwrapStoredWork(saved.doc);
                if (unwrapped instanceof Refused) {
                  return yield* new InvalidRead({
                    message: unwrapped.message,
                    status: unwrapped.status,
                    problem: unwrapped.problem,
                  });
                }
                return HttpServerResponse.jsonUnsafe({
                  route: requestedRoute,
                  doc: unwrapped.doc,
                  revision: unwrapped.revision,
                  handle: workHandle(saved.key, unwrapped.revision),
                  schemaVersion: unwrapped.schemaVersion,
                  seq: 0,
                });
              }
            } else if (id === "work.apply" && restorePoint === historyPoint) {
              yield* resolveHistoricalWork();
            } else {
              return yield* new InvalidRead({
                message: "needs live Revit",
                status: 409,
                problem: "history.read-only",
              });
            }
          }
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
            ),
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
    const identity = Context.get(context, RequestIdentity);
    const mintWriter = () =>
      // effect-edge: island, phase 5
      Effect.runPromise(
        writer(identity).pipe(
          Effect.map((w) => ({ ok: true as const, writer: w })),
          Effect.catch((error) =>
            Effect.succeed({ ok: false as const, response: refusalResponse(error) }),
          ),
          Effect.provideContext(context),
        ),
      );
    const admitWrite = async () => {
      const minted = await mintWriter();
      return minted.ok ? undefined : minted.response;
    };
    let result: { response: Response } | { error: unknown };
    try {
      result = {
        response: await routes.dispatch(matched.id, matched.input, request, {
          ...ports,
          requestId: identity.requestId,
          identity,
          admitWrite,
          mintWriter,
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
) =>
  HttpRouter.use((router) =>
    addPeHttpRoutes(router, { pe: peOwnerHandler(routes, invocation) }),
  ).pipe(Layer.provide(httpProblems));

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
