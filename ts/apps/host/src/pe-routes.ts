import * as Agent from "@pe/host-contracts/agent";

import {
  normalizePeError,
  peProblem,
  serveDeclaredRoute,
  type DeclaredPeRoute,
  type ParsedPeInput,
} from "@pe/host-contracts/pe-api";
import { fileHomes, type FileHomes } from "./file-homes.ts";
import type { SpaceServices, ThreadPresence } from "./pe-services.ts";
import type { PlaceOpenIdentity } from "./shell-state.ts";
import type { TurnElementNamesObservation, TurnElementNamesRequest } from "./turn-element-names.ts";
import type { TimeAssist } from "./time/assist.ts";
import type { TimeDesk } from "./time/desk.ts";
import { hostAuthoredRefusal } from "./work-start.ts";

import { httpRoutes as peRoutes } from "@pe/host-contracts/agent/pe-api";

import { StateUnavailable } from "@pe/host-contracts/node/kinds";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import {
  ActionJournal,
  DesignSelectionResolver,
  Refused,
  RequestIdentity,
  RunRegistry,
  writer,
  type RequestIdentityValue,
  readSpaceScene,
  saveSpacePin,
  readSpacePin,
  type Writer,
} from "@pe/host-core";

import { matchPeRoute } from "@pe/product-catalog/catalog";
import type { CapabilityCatalogSource } from "./catalog/capabilities.ts";
import {
  type RouteWorkspace,
  type RouteWorkspaceRegistration,
  type TimelineReceipts,
} from "@pe/runtime";
import { Context, Effect } from "effect";
import {
  HttpEffect,
  HttpRouter,
  HttpServerError,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { apertureStatus, saveApertureGateway } from "./aperture-gateway.ts";
import { resolvedTargetHeaders } from "./call-route.ts";
import { actCapability, actRefusal, type CapabilityActPorts } from "./capability-act.ts";
import { requireHostMount, requirePeMount } from "./command-registry.ts";
import { homesStatus, writeHomesConfig } from "./content-roots.ts";
import { familySpecAsset } from "./family-spec.ts";
import { workActorOf } from "./gateway-catalog.ts";
import type { HomesServices } from "./home-apply.ts";
import { resolveHostVersion } from "./host-lifecycle.ts";
import {
  InvalidRead,
  doorProblemJson,
  isDoorFailure,
  refusalHeaders,
  refusalJson,
} from "./http-problems.ts";
import { readThreadWork, type NavigationSources } from "./navigation.ts";
import { PackageDiscoveryExceeded, podIconResponse, type AdmittedPackage } from "./pod-index.ts";
import { historyHeaders, historyReadOnly, pointSelection } from "@pe/host-core/selection";
import { localHistory } from "./reads/history-routes.ts";
import { hostTimeline, timelineReceipts } from "./reads/work-timeline.ts";
import { type ReceiptExporter } from "./receipt-export.ts";
import { documentRowSchema, readSessionScope } from "./session-inventory.ts";
import type { ShellState } from "./shell-state.ts";
import type { ThreadPointerPort } from "./thread-pointers.ts";

import { hostDescriptorSchema } from "@pe/host-contracts/host-descriptor";
import { NATIVE_ADAPTER_VERSION } from "@pe/host-contracts/native-adapter";

/** A recent document's path as words: folders and file for a local one; region, project and
 * model for a cloud one (its `{guid}` prefixes and %-escapes gone). */
function recentSegments(recent: Pick<Agent.CapabilityRecent, "path" | "isCloud">): string[] {
  const parts = recent.path
    .replace(/^cld:\/\//, "")
    .split(/[\\/]/)
    .filter(Boolean);
  return recent.isCloud
    ? parts.map((part) => decodeURIComponent(part).replace(/^\{[^}]*\}/, ""))
    : parts;
}

/** A path or a cloud guid, the way two observations of one document compare. */
const sameDocument = (value: string) =>
  value.replace(/\//g, "\\").replace(/[{}]/g, "").toLowerCase();

/**
 * Revit's recent documents as capability rows. A recent document that is open now is dropped: its
 * `doc:` row wins. One row per key (a file in several years' lists keeps its most recent entry).
 * They rank below every open document: the SDK's rank 1 (most recent) is -1 here.
 */
function recentRows(catalog: {
  machine: Agent.MentionMachine;
  recents?: Agent.CapabilityRecent[];
}): Agent.Capability[] {
  const open = new Set([
    ...Agent.machineAttachments(catalog.machine)
      .flatMap((session) => session.documents ?? [])
      .flatMap((document) => (document.address ? [sameDocument(document.address)] : [])),
    ...(catalog.machine.revit.sessions ?? [])
      .flatMap((s) => s.documents ?? [])
      .flatMap((doc) =>
        [doc.path, "modelGuid" in doc ? doc.modelGuid : null]
          .filter((path): path is string => !!path)
          .map(sameDocument),
      ),
  ]);
  const seen = new Set<string>();
  return (
    [...(catalog.recents ?? [])]
      .sort((a, b) => a.rank - b.rank || b.year - a.year)
      // A template is never a document Pea acts on; families stay and say so.
      .filter((recent) => !/\.rte$/i.test(recent.path))
      .filter((recent) => {
        const key = sameDocument(Agent.recentKey(recent));
        const isOpen =
          open.has(sameDocument(recent.path)) ||
          (recent.modelGuid !== null && open.has(sameDocument(recent.modelGuid)));
        if (isOpen || seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map((recent) => ({
        key: Agent.recentKey(recent),
        kind: "recent" as const,
        icon: Agent.defaultCapabilityIcon("recent"),
        title: recent.title,
        // A local key already carries the path, so its words count once; a cloud key is guids, so its
        // decoded project and model names are the search words. Open documents then win the tie on rank.
        finds: recent.isCloud ? recentSegments(recent) : [],
        description: `Recent ${recent.isCloud ? "cloud model" : /\.rfa$/i.test(recent.path) ? "family file" : "local file"} from Revit ${recent.year}'s recent list; ${Agent.inventoryKnown(catalog.machine) ? "not open" : "open state unknown"}. pe_read it for openWith, then resolve an open lifetime before an op can target it.`,
        needs: "nothing" as const,
        effect: "query" as const,
        mutates: false,
        principal: Agent.capabilityPrincipals(false),
        input: {},
        source: "recents",
        rank: -recent.rank,
      }))
  );
}

type HostDescriptor = z.infer<typeof hostDescriptorSchema>;
const hostDescriptor = (version: string): HostDescriptor =>
  hostDescriptorSchema.parse({
    version,
    features: { peApi: 1, nativeAdapter: NATIVE_ADAPTER_VERSION },
  });

/**
 * The fields an open puts a Place on: a builtin's subject, as values (the `view.set` patch). A
 * registered Pod's fields are its owner's, so it opens on a document only and its fields are set
 * once open.
 */
function viewOpenFields(
  view: Agent.ViewRoute,
  subject?: Record<string, Agent.JsonValue>,
): { ok: true; fields?: Record<string, Agent.JsonValue> } | { ok: false; error: string } {
  if (!subject) return { ok: true };
  if (!view.builtin)
    return { ok: false, error: `${view.key} opens on a document only; set its fields once open` };
  const checked = Agent.routeAddress(view.builtin).agent.patch.safeParse(subject);
  return checked.success
    ? { ok: true, fields: checked.data }
    : { ok: false, error: `${view.key} subject: ${checked.error.message}` };
}

type RequestContext = Context.Context<RequestIdentity | RunRegistry>;

const callerThread = (caller: Agent.Caller) => (caller.kind === "pea" ? caller.thread : null);

export interface HostWork {
  workspace: RouteWorkspace;
  registrations: readonly RouteWorkspaceRegistration[];
  /** Bound here to the thread service so the call route dispatches pointers into thread meta. */
  pointers: ThreadPointerPort;
}

interface PeRoutesOptions {
  shell: ShellState;
  /** The core ActionJournal owner (for timeline receipts and bootstrap alignment). */
  journal: ActionJournal["Service"];
  /** Runs a scoped route Effect (used for journal reads). */
  runRouteEffect: <A, E>(work: Effect.Effect<A, E>) => Promise<A>;
  /** Aligns machine bootstrap through the core journal + read services. */
  alignBootstrap: (raw: unknown, by: Writer, identity: RequestIdentityValue) => Promise<unknown>;
  runSpace: <A>(work: Effect.Effect<A, Refused, SpaceServices>) => Promise<A>;
  /** The one Work door, over the core Work owner. */
  workspace: RouteWorkspace;
  /** The newest `host_fact.seq`, which `work.get` returns beside the Work (`/feed?after=<seq>`). */
  seq: () => number;
  navigation: NavigationSources;
  turnElementNames: (request: TurnElementNamesRequest) => Promise<TurnElementNamesObservation>;
  capabilityCatalog: Pick<CapabilityCatalogSource, "read" | "search">;
  capabilityAct: Omit<CapabilityActPorts, "tool" | "open">;
  podIconPackages: (scope: HostSessionScope) => Promise<readonly AdmittedPackage[]>;
  revitCommandIcon: (hash: string) => Buffer | null;
  contributionRead: (key: string, sha256?: string) => unknown;
  telemetry: ReceiptExporter;
  navigationLog: (
    receipt: Agent.NavigationReceipt,
    join?: { browserSessionId?: string; requestId?: string },
  ) => void;
  readGraph: (
    request: unknown,
    headers: Headers,
    identity: RequestIdentityValue,
  ) => Promise<unknown>;
  noticesPresence: (caller: string, presence: ThreadPresence) => void;
  homesServices: Context.Context<HomesServices>;
  /** Private time drafting. Each method checks its own local-owner admission. */
  time: TimeDesk;
  /** Provider-assisted drafting; local browser only, unavailable without a verified processor. */
  timeAssist: TimeAssist;
}

interface PeRouteInvocation {
  /** The identity the door admitted this request under (core `RequestIdentity`). */
  readonly identity: RequestIdentityValue;
  /** Mints a core `Writer` for this request, or returns a refusal Response. */
  readonly mintWriter: () => Promise<
    | { readonly ok: true; readonly writer: import("@pe/host-core").Writer }
    | { readonly ok: false; readonly response: Response }
  >;
}

type PeMatchedRoute = {
  readonly id: string;
  readonly route: DeclaredPeRoute;
  readonly params: Record<string, string>;
  readonly input: ParsedPeInput;
};

export type PeOwnerRouteHandler = (
  request: Request,
  context: RequestContext,
  matched: PeMatchedRoute,
) => Promise<Response>;

const json = (value: unknown, status = 200) => Response.json(value, { status });
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Pe routes a viewed History point admits. Pin and scene reads are addressed by UUID or digest and
 * never depend on the viewed point; pin creation is a live-view act and stays refused here.
 */
const HISTORICAL_PE_ROUTES = new Set([
  "reads.value",
  "features.get",
  "capabilities.list",
  "space.pin-read",
  "space.scene-artifact",
]);
const asInvalidRead = (error: Refused) =>
  new InvalidRead({ message: error.message, status: error.status, problem: error.problem });

/** A Place act's refusal, in words Pea and a person can act on. */
const placeRefusal = (result: Agent.ShellActResult) =>
  result.kind !== "refused"
    ? { error: `unexpected ${result.kind}` }
    : { reason: result.reason, error: Agent.shellRefusalText(result.reason) };

type RouteContext<B = unknown> = {
  readonly id: string;
  readonly params: Record<string, string>;
  /** The body `serveDeclaredRoute` already validated against this route's declared schema. */
  readonly body: B;
  readonly request: Request;
  readonly url: URL;
  readonly caller: Agent.Caller;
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
  const work = options.workspace;

  async function openPlace(
    identity: PlaceOpenIdentity,
    route: string,
    document: Agent.DocumentKey | null,
    fields: Record<string, Agent.JsonValue> | undefined,
    source: Agent.NavigationReceipt["source"],
    show?: { thread: string; facing?: Agent.RouteFacing },
  ) {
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
    options.navigationLog(
      {
        source,
        destination: Agent.routeOf(route),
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

  const receiptsNow: TimelineReceipts = () =>
    options.runRouteEffect(
      timelineReceipts(options.journal).pipe(
        Effect.provideService(RequestIdentity, {
          requestId: randomUUID(),
          caller: { kind: "human", via: "local" },
          readOnly: true,
        }),
      ),
    );
  /** The open models, which resolve a `project:<id>` file home and a document's project root. */
  const openDocuments = async () =>
    z.array(documentRowSchema).parse(await options.navigation.documents());
  // ponytail: route options carry no Pods root yet, so a `pod:` file resolves under the product's
  // Pods roots here while command admission uses the runtime's; pass it in with the composition.
  const homes = fileHomes(openDocuments);

  const runWorkWrite =
    <T>(
      run: (
        input: {
          scope: Agent.WorkKey;
          route: string;
          by: "pea" | "human";
          caller: Agent.Caller;
          writer: Writer;
        },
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
        if (error instanceof Refused) return Response.json(...refusalJson("work", error));
        throw error;
      }
      // A read-only identity, or a stopped or ended Pea run, writes no Work: no Writer, no write.
      const minted = await invocation.mintWriter();
      if (!minted.ok) return minted.response;
      const scope = await workKey(url, route, "write", homes);
      if (scope instanceof Response) return scope;
      try {
        return json(await run({ scope, route, by, caller, writer: minted.writer }, body));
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
      return run(ctx, options.telemetry);
    };

  const leasedView =
    <B>(
      run: (
        ctx: RouteContext<B>,
        route: string,
        leased: NonNullable<ReturnType<typeof Agent.viewRoute>>,
        conversation: (thread: string | null) => string | null,
      ) => Promise<Response> | Response,
    ): RouteHandler<B> =>
    (ctx) => {
      const route = ctx.params.route;
      const leased = route ? Agent.viewRoute(route, null) : null;
      if (!route || !leased)
        return json({ error: `No route ${ctx.request.method} ${ctx.url.pathname}` }, 404);
      return run(ctx, route, leased, (thread) =>
        thread === "self" ? callerThread(ctx.caller) : thread,
      );
    };

  const graphHandler: RouteHandler = async ({ request, invocation }) => {
    return json(
      await options.readGraph(await request.json(), request.headers, invocation.identity),
    );
  };

  /** Refusals carry their code and fixed words only: never a draft, an entry or activity. */
  const timeAnswer = async <A>(work: Effect.Effect<A, Refused>) => {
    const result = await options.runRouteEffect(Effect.result(work));
    return result._tag === "Success"
      ? json(result.success)
      : Response.json(...refusalJson("permission", result.failure));
  };
  const routeHandlers: RouteHandlers = {
    "reads.value": graphHandler,

    "space.pin": async ({ body }) => json(await options.runSpace(saveSpacePin(body))),
    "space.pin-read": async ({ params }) => json(await options.runSpace(readSpacePin(params.id!))),
    "space.scene-artifact": async ({ params }) => {
      const id = params.id!;
      if (!/^[a-f0-9]{64}$/.test(id)) return json({ error: "Invalid scene id" }, 400);
      const scene = await options.runSpace(readSpaceScene(id));
      if (scene.kind === "corrupt") return json({ error: "Scene artifact integrity failed" }, 409);
      if (scene.kind === "missing")
        return json(
          { error: "Scene artifact unavailable; capture it again from its document" },
          404,
        );
      return new Response(scene.bytes as Uint8Array<ArrayBuffer>, {
        headers: {
          "content-type": "application/octet-stream",
          "cache-control": "private, max-age=31536000, immutable",
        },
      });
    },

    "places.get": () => {
      const { outcome } = shell.read().Places;
      return outcome.kind === "success"
        ? Response.json(
            { ...outcome.value, ...shell.issuePlaceTicket() },
            { headers: { "cache-control": "no-store" } },
          )
        : json({ error: outcome.error }, 503);
    },

    "places.put": async ({ body }) => {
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
      const saved = await saveApertureGateway(
        await request.json().catch(() => null),
        options.homesServices,
        invocation.identity,
      );
      return "refused" in saved
        ? json({ error: { code: "aperture.refused", message: saved.message } }, saved.status)
        : json(saved);
    },

    "time.day": ({ body, invocation }) => timeAnswer(options.time.day(invocation.identity, body)),
    "time.draft": ({ body, invocation }) =>
      timeAnswer(options.time.draft(invocation.identity, body)),
    "time.draft.save": ({ body, invocation }) =>
      timeAnswer(options.time.save(invocation.identity, body)),
    "time.accept": ({ body, invocation }) =>
      timeAnswer(options.time.accept(invocation.identity, body)),
    "time.propose.inspect": ({ body, invocation }) =>
      timeAnswer(options.time.inspect(invocation.identity, body)),
    "time.propose": ({ body, invocation }) =>
      timeAnswer(options.time.propose(invocation.identity, body)),
    "time.propose.status": ({ body, invocation }) =>
      timeAnswer(options.time.status(invocation.identity, body)),
    "time.assist.check": ({ invocation }) =>
      timeAnswer(options.timeAssist.check(invocation.identity)),
    "time.assist": ({ body, invocation }) =>
      timeAnswer(options.timeAssist.draft(invocation.identity, body)),
    "time.assist.cancel": ({ body, invocation }) =>
      timeAnswer(options.timeAssist.cancel(invocation.identity, body)),
    "time.context.stage": ({ body, invocation }) =>
      timeAnswer(options.time.stage(invocation.identity, body)),

    "notices.presence": async ({ params, body, request, url }) => {
      if (params.caller === undefined)
        return json({ error: `No route ${request.method} ${url.pathname}` }, 404);
      options.noticesPresence(params.caller, body);
      return json({ ok: true });
    },

    "features.get": () => Response.json(hostDescriptor(resolveHostVersion())),

    "machine.bootstrap": async ({ request, invocation }) => {
      const minted = await invocation.mintWriter();
      if (!minted.ok) return minted.response;
      return json(
        await options.alignBootstrap(await request.json(), minted.writer, invocation.identity),
      );
    },

    "family.spec": async ({ request, url }) => {
      const scope = readSessionScope(Object.fromEntries(request.headers), "asset");
      if (scope.documentKey) {
        const document = await options.navigation.documents();
        const matches = z
          .array(
            z.object({
              key: Agent.documentKeySchema.nullable(),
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
      if (!Agent.parseContributionKey(key))
        return json({ error: "Expected a canonical contribution key" }, 400);
      try {
        const value = await options.contributionRead(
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
      try {
        return json(await options.turnElementNames(body));
      } catch (error) {
        return json({ error: message(error) }, 409);
      }
    },

    "capabilities.act": async ({ body, request, invocation }) => {
      const { capabilityAct } = options;
      const findTool = (route: string) => {
        const builtin = Agent.appRouteByKey(route);
        return {
          builtin,
          path: builtin?.path ?? work.admittedRoutes().find((e) => e.key === route)?.address,
        };
      };
      const rawHeaderId = request.headers.get("x-pe-action-id");
      const headerActionId = rawHeaderId?.trim() || undefined;
      if (
        (rawHeaderId !== null &&
          (!headerActionId ||
            headerActionId.length > 256 ||
            /[\u0000-\u001f\u007f]/.test(headerActionId))) ||
        (body.id && headerActionId && body.id !== headerActionId)
      )
        return Response.json(
          { error: "Invalid or conflicting x-pe-action-id", code: "capability.invalid-action-id" },
          { status: 400, headers: { "x-pe-not-dispatched": "1" } },
        );
      let resolvedTarget: Agent.ExecutionTarget | undefined;
      let notDispatched = false;
      // Limit one response wait below the transport's five-minute headers timeout.
      // The command continues under its original id if the observer detaches.
      const wait = /^wait=(\d+)$/i.exec(request.headers.get("prefer") ?? "");
      const outcome = await actCapability(
        body,
        invocation.identity,
        {
          ...capabilityAct,
          tool: (route) => {
            const { builtin, path } = findTool(route);
            return path && (!builtin || (builtin.key === route && Agent.isDoToolRoute(builtin)))
              ? { address: path }
              : undefined;
          },
          open: async ({ route, document, fields, identity }, sent, principal) => {
            const { builtin, path } = findTool(route);
            if (!path) return actRefusal("capability.unavailable", "This tool is unavailable.");
            if (
              sent.surface === "revit-strip" &&
              builtin &&
              !Agent.appRouteMount(path, "revit-pane")
            )
              return actRefusal(
                "capability.no-surface",
                "This tool is unavailable in the Revit pane.",
              );
            const facing = Agent.routeFacingSchema.optional().parse(sent.input?.facing);
            const result = await openPlace(
              identity,
              route,
              document,
              fields,
              principal.kind === "pea" || principal.kind === "page" ? principal.kind : "typed",
              principal.kind === "pea" ? { thread: principal.thread, facing } : undefined,
            );
            return result.ok
              ? {
                  kind: "opened",
                  place: result.place,
                  revision: result.revision,
                  href: `${path}?place=${result.place.id}`,
                }
              : actRefusal(result.reason ?? "capability.open-failed", result.error);
          },
        },
        {
          actionId: body.id ?? headerActionId,
          ...(wait && (body.key === "op:instances.open" || body.key === "op:instances.start")
            ? { timeoutMs: Math.min(270, Number(wait[1])) * 1000 }
            : {}),
          sentAt: request.headers.get(Agent.ADMISSION_RESEND_HEADER) ?? undefined,
          onResolvedTarget: (target) => {
            resolvedTarget = target;
          },
          onNotDispatched: () => {
            notDispatched = true;
          },
        },
      );
      const headers: Record<string, string> = {
        ...(resolvedTarget ? resolvedTargetHeaders(resolvedTarget) : {}),
        ...(notDispatched ? { "x-pe-not-dispatched": "1" } : {}),
      };
      if (
        outcome.kind === "refused" &&
        (outcome.code === "pod.discovery.exceeded" || outcome.code.startsWith("run."))
      )
        return Response.json(
          { ...outcome, notDispatched: true },
          {
            status:
              outcome.code === "pod.discovery.exceeded"
                ? 503
                : outcome.code === "run.stopped"
                  ? 409
                  : 403,
            headers: { "x-pe-not-dispatched": "1" },
          },
        );
      return Object.keys(headers).length ? Response.json(outcome, { headers }) : json(outcome);
    },

    "capabilities.find": async ({ request, url }) => {
      const target = url.searchParams.get("target");
      if (
        url.searchParams.has("open") ||
        (target !== null && !Agent.documentKeySchema.safeParse(target).success)
      )
        return json({ error: "Expected a document key" }, 400);
      try {
        const parsed = Agent.capabilityFindQuerySchema.safeParse(
          Object.fromEntries(url.searchParams),
        );
        if (!parsed.success)
          return json({ error: "Invalid catalog filters", diagnostics: parsed.error.issues }, 400);
        const { session, target, sdk, ...filters } = parsed.data;
        const selected = {
          bridgeSessionId: session,
          documentKey: target,
          session:
            sdk === undefined ? undefined : Agent.sdkSessionSelectionSchema.parse(JSON.parse(sdk)),
        };
        const revalidate = Boolean(
          session &&
          target &&
          /(?:^|,)\s*no-cache\s*(?:,|$)/i.test(request.headers.get("cache-control") ?? ""),
        );
        const ribbon =
          filters.kind === "revit" ||
          (!filters.kind && Agent.doCapabilityKindOf(filters.key ?? "") === "revit");
        if (ribbon || filters.actions) {
          const matching = await options.capabilityCatalog.search(
            selected,
            ribbon ? "revit" : "actions",
            revalidate,
          );
          return json({
            ...matching,
            capabilities: Agent.findCapabilities(matching.capabilities, filters),
          });
        }
        const catalog = await options.capabilityCatalog.read(selected, revalidate);
        // Open and recent documents are rows too, so every door's one search finds them to mention.
        const capabilities = [
          ...catalog.capabilities,
          ...Agent.documentRows(catalog),
          ...recentRows(catalog),
        ];
        return json({
          ...catalog,
          capabilities: Object.keys(filters).length
            ? Agent.findCapabilities(capabilities, filters)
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
          await options.telemetry.submitAgentFeedback(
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
            options.navigationLog(body.navigation, {
              browserSessionId,
              requestId: invocation.identity.requestId,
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
      const document = open.target ? Agent.documentKeySchema.safeParse(open.target).data : null;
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

    "view.get": leasedView(async ({ url, caller }, route, _leased, conversation) => {
      const thread = conversation(url.searchParams.get("thread"));
      if (!thread) return json({ error: "thread required" }, 400);
      if (caller.kind === "pea" && caller.thread !== thread)
        return json({ error: "A Pea context may only read a view for its own conversation" }, 403);
      const places = shell.read().Places.outcome;
      const rows: readonly Agent.Place[] =
        places.kind === "success" && Array.isArray(places.value?.places) ? places.value.places : [];
      // The named instance, else the Place Pea last opened for this conversation, else the
      // route's newest: never an older Place another conversation or window left behind.
      const wanted = url.searchParams.get("instance") ?? shell.shownFor(thread);
      const ofRoute = rows.filter((p) => p.route === route);
      const openPlaceRow = wanted ? ofRoute.find((p) => p.id === wanted) : ofRoute.at(-1);
      if (!openPlaceRow) return json({ ok: false, error: "view unavailable", instances: [] }, 409);
      const mounted = Agent.workKeySchema.safeParse(openPlaceRow.work);
      const mountedWork =
        mounted.success && mounted.data.route === route
          ? await work.view(mounted.data, route)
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
      const keys = leased.builtin
        ? Object.keys(Agent.routeAddress(leased.builtin).agent.fields.shape)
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

    "work.get": async ({ params, url }) => {
      const route = params.route!;
      const scope = await workKey(url, route, "read", homes);
      if (scope instanceof Response) return scope;
      try {
        // Read before the Work: a commit between the two reads is then a fact after `seq`, which
        // `/feed?after=<seq>` delivers, never one the reader's cursor has already passed.
        const seq = options.seq();
        const view = await work.view(scope, route);
        return view ? json({ ...view, seq }) : json({ error: `unknown route '${route}'` }, 404);
      } catch (error) {
        if (isDoorFailure(error)) throw error;
        return json({ error: message(error) }, 403);
      }
    },

    "work.apply": runWorkWrite(({ scope, route, writer }, write) => {
      const hostAuthored = hostAuthoredRefusal(work.spec(route));
      if (hostAuthored) throw Error(hostAuthored);
      return work.write(
        scope,
        route,
        writer,
        write,
        write.kind === "restore" ? receiptsNow : undefined,
      );
    }),

    "work.history": runWorkWrite(({ by, caller, writer }, write) =>
      hostTimeline(work, receiptsNow, openDocuments).step(write, caller, by, writer),
    ),
  };

  async function icon(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname.startsWith("/pe/pod-icons/"))
      return podIconResponse(
        url.pathname,
        await options.podIconPackages(
          readSessionScope(Object.fromEntries(request.headers), "asset"),
        ),
      );
    if (request.method === "GET" && url.pathname.startsWith("/pe/revit-command-icons/")) {
      const hash = /^\/pe\/revit-command-icons\/([a-f0-9]{64})\.png$/.exec(url.pathname)?.[1];
      const png = hash && options.revitCommandIcon(hash);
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
    invocation: PeRouteInvocation,
  ): Promise<Response> {
    // `serveDeclaredRoute` validated `body` against this id's declared schema before dispatch.
    const handler = routeHandlers[id as PeRouteId] as RouteHandler | undefined;
    const url = new URL(request.url);
    if (!handler) return json({ error: `No route ${request.method} ${url.pathname}` }, 404);
    const caller: Agent.Caller = invocation.identity.caller;
    return handler({ id, params, body, request, url, caller, invocation });
  }

  const handle: PeOwnerRouteHandler = (request, context, matched) => {
    const identity = Context.get(context, RequestIdentity);
    return dispatch(matched.id, matched.input, request, {
      identity,
      mintWriter: async () => {
        const minted = await options.runRouteEffect(
          writer(identity).pipe(Effect.provideContext(context), Effect.result),
        );
        return minted._tag === "Success"
          ? { ok: true, writer: minted.success }
          : { ok: false, response: Response.json(...refusalJson("work", minted.failure)) };
      },
    });
  };
  return { workspace: work, icon, handle };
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
): Promise<Agent.WorkKey | Response> {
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
    const key = Agent.parseWorkKey(`file:${file}`);
    if (!key || key.binding !== "file" || key.route !== route)
      return invalid(`Expected a ${route} file address <home>/<path>`);
    const refusal = await homes.admit(key.file);
    return refusal ? invalid(refusal, 409) : key;
  }
  const parsed = Agent.documentKeySchema.safeParse(target);
  return parsed.success && !Agent.isFileWorkRoute(route)
    ? Agent.bindWork(route, parsed.data)
    : invalid("Expected a document key");
}

/** Marks error responses already normalized by `addPeHttpRoutes` so `peApiErrorsLayer` skips rebuild. */
const normalizedPeResponses = new WeakSet<HttpServerResponse.HttpServerResponse>();

/** Single-pass Effect `HttpRouter` registration for every declared Pe door. */
export const addPeHttpRoutes = (
  router: HttpRouter.HttpRouter,
  handlers: Readonly<Record<string, PeOwnerRouteHandler>>,
  /** Absent (a bare route table): a viewed point serves nothing and every write stays closed. */
  selections?: DesignSelectionResolver["Service"],
) =>
  Effect.gen(function* () {
    for (const route of Object.values(peRoutes)) {
      const handle = handlers[route.owner];
      if (!handle) continue;
      const { id, method, path } = requirePeMount(route.method, route.path);
      yield* router.add(method, path, (request) =>
        Effect.gen(function* () {
          const context = yield* Effect.context<RequestIdentity | RunRegistry>();
          const rawParams = yield* HttpRouter.params;
          const held = historyHeaders(request.headers);
          if (held.point !== null && !HISTORICAL_PE_ROUTES.has(id)) {
            // Only a point's own Work, and its one explicit revision-checked Restore, pass a point.
            const restoring = id === "work.apply" && held.restore;
            if (!selections || (id !== "work.get" && !restoring))
              return yield* asInvalidRead(historyReadOnly());
            yield* localHistory(Context.get(context, RequestIdentity).caller);
            const query = new URL(request.originalUrl, "http://host").searchParams;
            const target =
              !query.has("file") && !query.has("open") && !query.has("work")
                ? Agent.documentKeySchema.safeParse(query.get("target")).data
                : undefined;
            const selection = target ? pointSelection(held, target) : null;
            if (!selection || !rawParams.route)
              return yield* new InvalidRead({
                message: "History Work is addressed by a document target and route",
                status: 409,
                problem: "selection.document-mismatch",
              });
            const saved = yield* selections
              .savedWork(selection, rawParams.route)
              .pipe(Effect.mapError(asInvalidRead));
            // Viewing serves the point's recorded Work, never live Work; only the explicit Restore
            // reads the live revision (to fence its one Work edit) and then applies.
            if (id === "work.get" && !held.restore)
              return HttpServerResponse.jsonUnsafe({
                route: rawParams.route,
                doc: saved.doc,
                revision: saved.revision,
                handle: Agent.workHandle(saved.key, saved.revision),
                // A checkpoint keeps the bare document and its revision, not the schema stamp.
                schemaVersion: null,
                seq: 0,
              });
          }
          const response = yield* HttpEffect.fromWebHandler((web) =>
            serveDeclaredRoute(id, route, rawParams, web, (req, params, input) =>
              handle(req, context, { id, route, params, input }).catch((error) => {
                if (error instanceof StateUnavailable)
                  return json({ error: "Could not read saved state. Try again shortly." }, 503);
                if (!isDoorFailure(error)) throw error;
                return Response.json(...doorProblemJson(error));
              }),
            ),
          );
          if (response.status >= 400) normalizedPeResponses.add(response);
          return response;
        }),
      );
    }
  });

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

const invalidParamEncoding = () =>
  peProblem(400, "route.input", "Invalid route parameter encoding");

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
        if (
          HttpServerError.isHttpServerError(outcome.failure) &&
          outcome.failure.reason._tag === "RouteNotFound" &&
          !matchPeRouteChecked(request.method, path).ok
        )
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
