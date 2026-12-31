import { findCapabilities } from "./catalog/find-pages.ts";
import { routeDeclarations } from "@pe/host-contracts/agent/route-manifest";
type RouteViewRoute = {
  [K in Agent.RouteKey]: (typeof routeDeclarations)[K] extends { manifest: object; agent: object }
    ? K
    : never;
}[Agent.RouteKey];
const builtinViewRoute = (route: string) =>
  Agent.routeKeys.find(
    (key): key is RouteViewRoute =>
      key === route && "agent" in routeDeclarations[key] && "manifest" in routeDeclarations[key],
  ) ?? null;
import * as Agent from "@pe/host-contracts/agent";

import {
  normalizePeError,
  peProblem,
  serveDeclaredRoute,
  type DeclaredPeRoute,
  type ParsedPeInput,
} from "@pe/host-contracts/pe-api";
import { cellEditor, type CellEditDeps } from "./cell-edit.ts";
import { readTier } from "@pe/host-internal/settings-files";
import { peaStanding } from "@pe/product-catalog/contracts";
import { fileHomes, type FileHomes } from "./file-homes.ts";
import type { ReadingPublication } from "./pod-readings.ts";
import type { SpaceServices, ThreadPresence } from "./pe-services.ts";
import type { PlaceOpenIdentity } from "./shell-state.ts";
import type { TurnElementNamesObservation, TurnElementNamesRequest } from "./turn-element-names.ts";
import { hostAuthoredRefusal } from "./work-start.ts";

import { httpRoutes as peRoutes } from "@pe/host-contracts/agent/pe-api";

import { StateUnavailable } from "@pe/host-contracts/node/kinds";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import {
  DesignSelectionResolver,
  mountDoorRoute,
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
import { type RouteWorkspace, type RouteWorkspaceRegistration } from "@pe/runtime";
import { Context, Effect } from "effect";
import {
  HttpEffect,
  HttpRouter,
  HttpServerError,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { z } from "zod";
import { apertureStatus, saveApertureGateway } from "./aperture-gateway.ts";
import {
  createShareCode,
  isShareRefusal,
  revokeShareClient,
  setShareEnabled,
  shareStatus,
  type ShareRefusal,
} from "./share-service.ts";
import { catalogOpening } from "./host-catalog.ts";
import { resolvedTargetHeaders } from "./call-route.ts";
import { OPERATION_READ } from "./reads/desktop-reads.ts";
import { resolvePodActScript } from "./operation-script.ts";
import { runPodScript } from "./pod-jobs.ts";
import { withMintedContext } from "./page-identity.ts";
import { join } from "node:path";
import { executionTargetScope, resolveRoster, type RevitFleet } from "@pe/host-core";
import type { CallRouteOwners } from "./call-route.ts";
import type { openHostCatalog } from "./host-catalog.ts";
import { requireHostMount, requirePeMount } from "./command-registry.ts";
import { homesStatus, writeHomesConfig } from "./content-roots.ts";
import { familySpecAsset } from "./family-spec.ts";
import type { HomesServices } from "./home-apply.ts";
import { resolveHostVersion } from "./host-lifecycle.ts";
import {
  InvalidRead,
  type DoorFailure,
  doorProblemJson,
  isDoorFailure,
  logDoorFailure,
  REFUSAL_HEADER,
  refusalJson,
} from "./http-problems.ts";
import { readThreadWork } from "./navigation.ts";
import { PackageDiscoveryExceeded, podIconResponse, type AdmittedPackage } from "./pod-index.ts";
import { historyHeaders, historyReadOnly, pointSelection } from "@pe/host-core/selection";
import type { hostTimeline } from "./reads/work-timeline.ts";
import { type ReceiptExporter } from "./receipt-export.ts";
import { documentRowSchema, readSessionScope } from "./session-inventory.ts";
import type { ShellState } from "./shell-state.ts";
import type { ThreadPointerPort } from "./thread-pointers.ts";

import { hostDescriptorSchema } from "@pe/host-contracts/host-descriptor";
import { NATIVE_ADAPTER_VERSION } from "@pe/host-contracts/native-adapter";

function recentSegments(recent: Pick<Agent.CapabilityRecent, "path" | "isCloud">): string[] {
  const parts = recent.path
    .replace(/^cld:\/\//, "")
    .split(/[\\/]/)
    .filter(Boolean);
  return recent.isCloud
    ? parts.map((part) => decodeURIComponent(part).replace(/^\{[^}]*\}/, ""))
    : parts;
}

const sameDocument = (value: string) =>
  value.replace(/\//g, "\\").replace(/[{}]/g, "").toLowerCase();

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
        [doc.key.modelPath, doc.key.cloudModelGuid]
          .filter((path): path is string => !!path)
          .map(sameDocument),
      ),
  ]);
  const seen = new Set<string>();
  return [...(catalog.recents ?? [])]
    .sort((a, b) => a.rank - b.rank || b.year - a.year)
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
      finds: recent.isCloud ? recentSegments(recent) : [],
      description: `Recent ${recent.isCloud ? "cloud model" : /\.rfa$/i.test(recent.path) ? "family file" : "local file"} from Revit ${recent.year}'s recent list; ${Agent.inventoryKnown(catalog.machine) ? "not open" : "open state unknown"}. Resolve an open lifetime before targeting it.`,
      needs: "nothing" as const,
      effect: "query" as const,
      mutates: false,
      input: {},
      source: "recents",
      rank: -recent.rank,
    }));
}

type HostDescriptor = z.infer<typeof hostDescriptorSchema>;
const hostDescriptor = (version: string): HostDescriptor =>
  hostDescriptorSchema.parse({
    version,
    features: { peApi: 1, nativeAdapter: NATIVE_ADAPTER_VERSION },
  });

type RequestContext = Context.Context<RequestIdentity | RunRegistry>;

const callerThread = (caller: Agent.Caller) => (caller.kind === "pea" ? caller.thread : null);

export interface HostWork {
  parameters?: CellEditDeps["parameters"];
  workspace: RouteWorkspace;
  registrations: readonly RouteWorkspaceRegistration[];
  pointers: ThreadPointerPort;
}

interface PeRoutesOptions {
  parameters?: CellEditDeps["parameters"];
  shell: ShellState;
  timeline: ReturnType<typeof hostTimeline>;
  runRouteEffect: <A, E>(work: Effect.Effect<A, E>) => Promise<A>;
  runSpace: <A>(work: Effect.Effect<A, Refused, SpaceServices>) => Promise<A>;
  openCitation: (sha256: string, query: unknown) => Promise<Response>;
  workspace: RouteWorkspace;
  seq: () => number;
  observe: (body: z.infer<typeof Agent.activityObserveSchema>) => Promise<number | null>;
  peaRun?: (
    body: z.infer<typeof Agent.peaRunRequestSchema>,
  ) => Promise<z.infer<typeof Agent.peaRunResultSchema>>;
  openDocuments: () => Promise<unknown>;
  listDocuments?: () => Promise<z.output<(typeof peRoutes)["documents.list"]["output"]>>;
  capturePage?: (input: {
    readonly key: string;
    readonly documentKey?: string;
    readonly width?: number;
    readonly origin: string;
  }) => Promise<unknown>;
  projectFolders?: Parameters<typeof fileHomes>[2];
  turnElementNames: (
    request: TurnElementNamesRequest,
    identity: RequestIdentityValue,
  ) => Promise<TurnElementNamesObservation>;
  freshPods: () => Promise<void>;
  capabilityCatalog: Pick<CapabilityCatalogSource, "read" | "search">;
  fleet: RevitFleet["Service"];
  executeCommand: CallRouteOwners["executeCommand"];
  scopedPointer: Effect.Success<ReturnType<typeof openHostCatalog>>["scopedPointer"];
  scopedPages: Effect.Success<ReturnType<typeof openHostCatalog>>["scopedPages"];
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
  publishReading: (pod: string, publication: ReadingPublication) => Promise<string | null>;
  noticesPresence: (caller: string, presence: ThreadPresence) => void;
  homesServices: Context.Context<HomesServices>;
  shareStateDir: string;
}

interface PeRouteInvocation {
  readonly identity: RequestIdentityValue;
  readonly recorded?: unknown;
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
  readonly recorded?: unknown;
};

export type PeOwnerRouteHandler = (
  request: Request,
  context: RequestContext,
  matched: PeMatchedRoute,
) => Promise<Response>;

const json = (value: unknown, status = 200) => Response.json(value, { status });
const shareJson = (value: object | ShareRefusal) =>
  isShareRefusal(value)
    ? json({ error: { code: "share.refused", message: value.message } }, value.status)
    : json(value);
const apertureJson = (
  value: object | { readonly refused: true; readonly status: number; readonly message: string },
) =>
  "refused" in value
    ? json({ error: { code: "aperture.refused", message: value.message } }, value.status)
    : json(value);
const readJsonOrNull = (request: Request) => request.json().catch(() => null);
const guardedJson = async (run: () => Promise<unknown>, errorStatus: number) => {
  try {
    return json(await run());
  } catch (error) {
    return json({ error: message(error) }, errorStatus);
  }
};
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const HISTORICAL_PE_ROUTES = new Set([
  "reads.value",
  "features.get",

  "space.pin-read",
  "space.scene-artifact",
]);
const asInvalidRead = (error: Refused) =>
  new InvalidRead({ message: error.message, status: error.status, problem: error.problem });

const placeRefusal = (result: Agent.ShellActResult) =>
  result.kind !== "refused"
    ? { error: `unexpected ${result.kind}` }
    : {
        reason: result.reason,
        error: [
          Agent.shellRefusalText(result.reason),
          ...("error" in result ? [result.error] : []),
        ].join(" "),
      };

type RouteContext<B = unknown> = {
  readonly id: string;
  readonly params: Record<string, string>;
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
type RouteHandlers = { [K in PeRouteId]?: RouteHandler<DeclaredBody<K>> };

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

  const openDocuments = async () => z.array(documentRowSchema).parse(await options.openDocuments());
  // TODO: 2026-12-21 Pass the same Pods roots as command admission before supporting custom roots in route options.
  const homes = fileHomes(openDocuments, undefined, options.projectFolders);

  const permission = (route: string) => {
    const standing = peaStanding(route);
    return (
      standing &&
      Agent.serveSetting(
        [readTier("user", "pea", null)],
        standing.home.tiers,
        standing.home.path,
        standing.domain.shape,
        "stage",
      ).value
    );
  };
  const editCells = cellEditor({
    standing: (route) => permission(route) === "apply",
    parameters: options.parameters,
    workspace: work,
    documents: openDocuments,
    admit: homes.admit,
    closed: (route) => hostAuthoredRefusal(work.spec(route)) ?? work.closed(route) ?? null,
  });

  const runWorkWrite =
    <T>(
      run: (
        input: {
          scope: Agent.WorkKey;
          route: string;
          writer: Writer;
          recorded: unknown;
        },
        write: T,
      ) => Promise<unknown>,
    ): RouteHandler<T> =>
    async ({ params, url, request, body, invocation }) => {
      const route = params.route;
      if (!route) return json({ error: `No route ${request.method} ${url.pathname}` }, 404);
      const minted = await invocation.mintWriter();
      if (!minted.ok) return minted.response;
      const scope = await workKey(url, route, "write", homes);
      if (scope instanceof Response) return scope;
      try {
        return json(
          await run({ scope, route, writer: minted.writer, recorded: invocation.recorded }, body),
        );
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

  const leasedView =
    <B>(
      run: (
        ctx: RouteContext<B>,
        route: RouteViewRoute,
        conversation: (thread: string | null) => string | null,
      ) => Promise<Response> | Response,
    ): RouteHandler<B> =>
    (ctx) => {
      const route = builtinViewRoute(ctx.params.route ?? "");
      if (!route) return json({ error: `No route ${ctx.request.method} ${ctx.url.pathname}` }, 404);
      return run(ctx, route, (thread) => {
        if (thread === null || thread === "self") return callerThread(ctx.caller);
        return thread.length <= 256 ? thread : null;
      });
    };

  const graphHandler: RouteHandler = async ({ request, invocation }) => {
    const asked = await request.json();
    const answer = await options.readGraph(asked, request.headers, invocation.identity);
    if (asked?.read !== OPERATION_READ) return json(answer);
    const { value, target, revision } = (
      answer as {
        value: { value: unknown; target?: Agent.ExecutionTarget; revision?: number };
      }
    ).value;
    const fence = request.headers.get("x-pe-document-fence");
    const headers: Record<string, string> = {
      ...(target && resolvedTargetHeaders(target)),
      ...(revision !== undefined && { "x-pe-resolved-revision": `${revision}` }),
    };
    if (fence && fence !== headers["x-pe-resolved-fence"])
      throw new InvalidRead({
        message: "The document opening changed. Read it again before acting.",
        status: 409,
        problem: "document.reopened",
      });
    return Response.json({ ...(answer as object), value }, { headers });
  };

  const routeHandlers: RouteHandlers = {
    "reads.value": graphHandler,

    "activity.observe": async ({ body }) => {
      const stored = await options.observe(body);
      return stored === null
        ? json(
            { error: "Too many sources have written activity. Reuse an existing from name." },
            409,
          )
        : json({ stored });
    },

    "pea.run": async ({ body }) => {
      if (!options.peaRun)
        return json(
          { error: "This host runs no Pod jobs. Open Pe.Tools, then call pea.run on its host." },
          503,
        );
      try {
        return json(await options.peaRun(body));
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : String(error) }, 502);
      }
    },

    "decisions.citation": ({ params, url }) =>
      options.openCitation(params.sha256!, Object.fromEntries(url.searchParams)),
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

    "homes.put": async ({ request, caller }) => {
      const body = await request.json();
      if (Object.hasOwn(body, "user") && caller.kind !== "human") {
        const error =
          "Only the person can move the user home, because it holds what Pea may do without asking. Nothing was moved. Ask them to change it in Settings › Host.";
        return json({ error }, 403);
      }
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

    "aperture.get": async () => apertureJson(await apertureStatus()),

    "aperture.put": async ({ request, invocation }) =>
      apertureJson(
        await saveApertureGateway(
          await readJsonOrNull(request),
          options.homesServices,
          invocation.identity,
        ),
      ),

    "share.get": async () => shareJson(await shareStatus(options.shareStateDir)),

    "share.put": async ({ request }) =>
      shareJson(await setShareEnabled(options.shareStateDir, await readJsonOrNull(request))),

    "share.create-code": async ({ request }) =>
      shareJson(await createShareCode(await readJsonOrNull(request))),

    "share.revoke": async ({ request }) =>
      shareJson(await revokeShareClient(await readJsonOrNull(request))),

    "notices.presence": async ({ params, body, request, url }) => {
      if (params.caller === undefined)
        return json({ error: `No route ${request.method} ${url.pathname}` }, 404);
      options.noticesPresence(params.caller, body);
      return json({ ok: true });
    },

    "features.get": () => Response.json(hostDescriptor(resolveHostVersion())),

    "family.spec": async ({ request, url }) => {
      const scope = readSessionScope(Object.fromEntries(request.headers), "asset");
      if (scope.documentKey) {
        const document = await options.openDocuments();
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

    "thread-work.get": () => guardedJson(() => readThreadWork(work, options.openDocuments), 502),

    "documents.list": () =>
      guardedJson(
        async () =>
          options.listDocuments
            ? options.listDocuments()
            : { documents: [], cloudStatus: "disabled" },
        502,
      ),

    "pages.capture": async ({ body, url }) =>
      options.capturePage
        ? guardedJson(() => options.capturePage!({ ...body, origin: url.origin }), 422)
        : json({ error: "Page capture is unavailable." }, 503),

    "turn.element-names": ({ body, invocation }) =>
      guardedJson(() => options.turnElementNames(body, invocation.identity), 409),

    "pages.launch": async ({ body, invocation, caller }) => {
      const { key, target, opening, input = {} } = body;
      const scope = executionTargetScope(target);
      const document = target?.kind === "document" ? target.key : null;
      const denied = (code: string, reason: string, notSent = true) => {
        let next: { kind: "again" } | { kind: "use"; target: string } = { kind: "again" };
        if (code === "place-limit" && (caller.kind === "pea" || caller.kind === "external-mcp")) {
          const { outcome } = shell.read().Places;
          if (outcome.kind === "success") {
            const choices = outcome.value.places.map(({ id, route, fields }) => {
              const page = Agent.subjectSchema(1).safeParse(fields.page).data;
              const title =
                (page && Agent.nameOf(page)) || Agent.appRouteByKey(route)?.title || route;
              return { title, input: { body: { kind: "close-place", reads: {}, id } } };
            });
            next = { kind: "use", target: "places.put" };
            reason += ` Call host("places.put", input) for one of these Places, then retry.\n${JSON.stringify(choices)}`;
          }
        }
        return Response.json(
          { kind: "refused", refused: true, code, reason, next },
          { headers: { [REFUSAL_HEADER]: code, ...(notSent && { "x-pe-not-dispatched": "1" }) } },
        );
      };
      if (document) {
        const matched = resolveRoster(
          await options.runRouteEffect(options.fleet.roster),
          scope,
          "native",
        );
        if (matched instanceof Refused) return denied(matched.problem, matched.message);
      }
      const pointer = document ? await options.scopedPointer(scope) : undefined;
      if (opening) {
        const page = Agent.pageSlugOf(key);
        const route = page ? "page" : Agent.parseRouteKey(key)?.route;
        const tool = route && Agent.appRouteByKey(route);
        if (!tool || !route || (!page && !Agent.isDoToolRoute(tool)))
          return denied("capability.unavailable", "Unknown tool");
        if (body.surface === "revit-strip" && !Agent.appRouteMount(tool.path, "revit-pane"))
          return denied("capability.no-surface", "Unavailable in the Revit pane.");
        const { facing: _facing, ...fields } = input;
        if (page) {
          if (
            (pointer === undefined && document) ||
            !(await options.scopedPages(scope, pointer ?? null, true)).rows.some(
              (r) => r.key === key,
            )
          )
            return denied("capability.unavailable", "Page unavailable");
          fields.page = Agent.oneName(page);
        }
        const result = await openPlace(
          opening,
          route,
          document,
          fields,
          caller.kind === "page" ? "page" : "typed",
        );
        return result.ok
          ? json({
              kind: "opened",
              place: result.place,
              revision: result.revision,
              href: tool.path + "?place=" + result.place.id,
            })
          : denied(result.reason ?? "capability.open-failed", result.error);
      }
      const ref = Agent.parseContributionKey(key);
      const script =
        ref?.kind === "script"
          ? await resolvePodActScript(
              key,
              caller.kind === "page" ? caller.page : undefined,
              pointer,
            )
          : undefined;
      if (ref?.kind === "script" && (!script || "problem" in script))
        return denied("capability.unavailable", script?.problem ?? "Unknown script");
      if (ref && script && !("problem" in script) && ref.path.endsWith(".ts")) {
        const data = await withMintedContext(caller, (context) =>
          runPodScript(join(script.podDirectory, ref.path), {
            context,
            input: input.input,
            ...(typeof input.timeoutSeconds === "number" && {
              timeoutSeconds: input.timeoutSeconds,
            }),
          }),
        );
        return json({ kind: "executed", result: { kind: "immediate", data: data ?? null } });
      }
      if (target?.kind !== "document" || !("fence" in target))
        return denied("stale-fence", "Choose an exact Revit document opening.");
      const commandId = key.slice(6);
      const receipt = await options.runRouteEffect(
        options.executeCommand(
          {
            id: body.id ?? crypto.randomUUID(),
            target,
            key: ref ? "scripting.execute" : "revit.apply.command.execute",
            input: ref ? { ...input, sourcePath: ref.path, ...script } : { commandId },
          },
          invocation.identity,
          { wait: true, ...(!ref && { route: "revit.post" }) },
        ),
      );
      if (ref || receipt.state === "running")
        return json({ kind: "executed", result: { kind: "receipt", receipt } });
      const failure =
        receipt.state === "incomplete"
          ? receipt.steps.findLast((r) => r.state === "failed")
          : receipt;
      if (failure?.state === "failed") {
        const bad = failure.issues?.find(
          (i) => i.instancePath === "$.commandId" && i.code === "RibbonCommandUnavailable",
        );
        return denied(
          bad ? "revit.command.unavailable" : "revit.command.refused",
          bad?.message ?? failure.error,
          false,
        );
      }
      const res = receipt.state === "succeeded" ? receipt.result : null;
      return res && typeof res === "object" && "commandId" in res && res.commandId === commandId
        ? json({ kind: "posted", commandId })
        : denied("capability.post-unconfirmed", "Revit has not confirmed " + receipt.id, false);
    },

    "capabilities.find": async ({ request, url }) => {
      const target = url.searchParams.get("target");
      if (
        url.searchParams.has("open") ||
        ["target", "session", "sdk"].some((key) => url.searchParams.getAll(key).length > 1) ||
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
        const address = {
          bridgeSessionId: session,
          documentKey: target,
          session:
            sdk === undefined ? undefined : Agent.sdkSessionSelectionSchema.parse(JSON.parse(sdk)),
        };
        const searching = Object.keys(filters).length > 0;
        await options.freshPods();
        const observe = async () => {
          if (!target || !(searching || session || sdk)) return;
          return catalogOpening(await options.runRouteEffect(options.fleet.roster), address);
        };
        const before = await observe();
        const selected = before
          ? { ...address, bridgeSessionId: before.session, documentFence: before.fence }
          : address;
        const answer = async (value: unknown) => {
          const after = before && (await observe());
          return after &&
            before &&
            before.session === after.session &&
            Agent.sameOpenFence(before.fence, after.fence)
            ? Response.json(value, { headers: resolvedTargetHeaders(before) })
            : json(value);
        };
        const revalidate = Boolean(
          selected.bridgeSessionId &&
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
          return await answer({
            ...matching,
            capabilities: findCapabilities(matching.capabilities, filters),
          });
        }
        const catalog = await options.capabilityCatalog.read(selected, revalidate);
        const capabilities = [
          ...catalog.capabilities,
          ...Agent.documentRows(catalog),
          ...recentRows(catalog),
        ];
        return await answer({
          ...catalog,
          capabilities: searching ? findCapabilities(capabilities, filters) : capabilities,
        });
      } catch (error) {
        return json({ error: message(error) }, 502);
      }
    },

    "agent-feedback.submit": async ({ body, caller }) => {
      const result = await options.telemetry.submitAgentFeedback(body, caller);
      return result.delivery === "accepted"
        ? json({ feedbackId: result.feedbackId })
        : json({ error: result.error }, 503);
    },

    "diagnostics.submit": async ({ body, request, invocation }) => {
      try {
        if (body.body.navigation)
          options.navigationLog(body.body.navigation, {
            browserSessionId: body.browserSessionId,
            requestId: invocation.identity.requestId,
          });
        if (body.body.code !== "navigation")
          await options.telemetry.diagnostics(body, request.headers.get("x-pe-web-build"));
        return json({ accepted: true });
      } catch {
        return json({ error: "Diagnostic receipt persistence failed" }, 503);
      }
    },

    "feedback.submit": async ({ body, request }) =>
      json(await options.telemetry.submitFeedback(body, request.headers.get("x-pe-web-build"))),

    "view.open": leasedView(async ({ body: open, caller }, route, conversation) => {
      const thread = conversation(open.thread);
      if (!thread) return json({ ok: false, error: "A conversation is required" }, 400);
      const fields = open.subject && Agent.routeAddress(route).agent.patch.safeParse(open.subject);
      if (fields && !fields.success)
        return json({ ok: false, error: `${route} subject: ${fields.error.message}` }, 400);
      const document = open.target ? Agent.documentKeySchema.safeParse(open.target).data : null;
      if (document === undefined)
        return json({ ok: false, error: `not a document key: ${open.target}` }, 400);
      const { requestId, hostStart, ticket } = open;
      const result = await openPlace(
        { requestId, hostStart, ticket },
        route,
        document,
        fields?.data,
        caller.kind === "pea" ? "pea" : "typed",
        { thread, facing: open.facing },
      );
      if (!result.ok) {
        const { status, ...refusal } = result;
        return json(refusal, status);
      }
      return json({ ok: true, place: result.place });
    }),

    "view.get": leasedView(async ({ url }, route, conversation) => {
      const thread = conversation(url.searchParams.get("thread"));
      if (!thread) return json({ error: "thread required" }, 400);
      const places = shell.read().Places.outcome;
      const rows: readonly Agent.Place[] =
        places.kind === "success" && Array.isArray(places.value?.places) ? places.value.places : [];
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

    "view.set": leasedView(async ({ body: set }, route, conversation) => {
      const thread = conversation(set.thread);
      if (!thread) return json({ ok: false, error: "A conversation is required" }, 400);
      const keys = Object.keys(Agent.routeAddress(route).agent.fields.shape);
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
      if (!builtinViewRoute(route)) await options.freshPods();
      const scope = await workKey(url, route, "read", homes);
      if (scope instanceof Response) return scope;
      try {
        const seq = options.seq();
        const view = await work.view(scope, route);
        const peaMay = permission(route);
        return view
          ? json({ ...view, seq, ...(peaMay && { peaMay }) })
          : json({ error: `unknown route '${route}'` }, 404);
      } catch (error) {
        if (isDoorFailure(error)) throw error;
        return json({ error: message(error) }, 403);
      }
    },

    "work.apply": runWorkWrite(({ scope, route, writer, recorded }, write) => {
      if (
        route === Agent.PARAMETER_VALUES_ROUTE &&
        !recorded &&
        write.kind === "apply" &&
        write.patches.some(({ path }) => path[0] !== "putBack")
      )
        throw Error("Stage parameters through cells.edit with the current Work handle.");
      const hostAuthored = hostAuthoredRefusal(work.spec(route));
      if (hostAuthored) throw Error(hostAuthored);
      return work.write(scope, route, writer, write, recorded, permission(route) === "apply");
    }),

    "cells.edit": async ({ body, invocation }) => {
      const minted = await invocation.mintWriter();
      return minted.ok ? json(await editCells(body, minted.writer)) : minted.response;
    },

    "readings.publish": async ({ body, caller, invocation }) => {
      const minted = await invocation.mintWriter();
      if (!minted.ok) return minted.response;
      const pod =
        caller.kind === "page" ? Agent.parseContributionKey(caller.page)?.packageId : undefined;
      const error = pod
        ? await options.publishReading(pod, body)
        : "Only a Page inside a Pod publishes a reading.";
      return json(error === null ? { ok: true } : { ok: false, error });
    },

    "work.history": runWorkWrite(({ writer }, write) => options.timeline.step(write, writer)),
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

  async function dispatch(
    id: string,
    { params, body }: Pick<ParsedPeInput, "params" | "body">,
    request: Request,
    invocation: PeRouteInvocation,
  ): Promise<Response> {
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
      recorded: matched.recorded,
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

const normalizedPeResponses = new WeakSet<HttpServerResponse.HttpServerResponse>();

export const addPeHttpRoutes = (
  router: HttpRouter.HttpRouter,
  handlers: Readonly<Record<string, PeOwnerRouteHandler>>,
  selections?: DesignSelectionResolver["Service"],
) =>
  Effect.gen(function* () {
    for (const route of Object.values(peRoutes)) {
      const handle = handlers[route.owner];
      if (!handle) continue;
      const { id, method, path, admission } = requirePeMount(route.method, route.path);
      yield* mountDoorRoute(router, admission, method, path, (request) =>
        Effect.gen(function* () {
          const context = yield* Effect.context<RequestIdentity | RunRegistry>();
          const rawParams = yield* HttpRouter.params;
          const held = historyHeaders(request.headers);
          let recorded: unknown;
          if (held.point !== null && !HISTORICAL_PE_ROUTES.has(id)) {
            const restoring = id === "work.apply" && held.restore;
            if (!selections || (id !== "work.get" && !restoring))
              return yield* asInvalidRead(historyReadOnly());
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
            if (restoring) recorded = saved.doc;
            if (id === "work.get" && !held.restore)
              return HttpServerResponse.jsonUnsafe({
                route: rawParams.route,
                doc: saved.doc,
                problems: saved.problems,
                revision: saved.revision,
                handle: Agent.workHandle(saved.key, saved.revision),
                schemaVersion: null,
                seq: 0,
              });
          }
          const failures: DoorFailure[] = [];
          const response = yield* HttpEffect.fromWebHandler((web) =>
            serveDeclaredRoute(id, route, rawParams, web, (req, params, input) =>
              handle(req, context, { id, route, params, input, recorded }).catch((error) => {
                if (error instanceof StateUnavailable)
                  return json({ error: "Could not read saved state. Try again shortly." }, 503);
                if (!isDoorFailure(error)) throw error;
                failures.push(error);
                return Response.json(...doorProblemJson(error));
              }),
            ),
          );
          yield* Effect.forEach(failures, logDoorFailure);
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
      yield* mountDoorRoute(
        router,
        mount.admission,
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

export const peApiErrorsLayer = HttpRouter.middleware(
  (handler) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const path = new URL(request.originalUrl, "http://host").pathname;
      const outcome = yield* Effect.result(handler);
      if (outcome._tag === "Failure") {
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
