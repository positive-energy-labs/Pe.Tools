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
  recentRows,
  routeAddress,
  routeFacingSchema,
  routeOf,
  sdkSessionSelectionSchema,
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
  ActionJournal,
  CheckpointHistory,
  Refused,
  RequestIdentity,
  RunRegistry,
  writer,
  type RequestIdentityValue,
  type Writer,
} from "@pe/host-core";
import {
  normalizePeError,
  peProblem,
  serveDeclaredRoute,
  type DeclaredPeRoute,
  type ParsedPeInput,
  type ThreadPresence,
} from "@pe/host-contracts/pe-api";
import type { CapabilityCatalogSource } from "@pe/product-catalog/node/capabilities";
import { matchPeRoute } from "@pe/product-catalog/catalog";
import {
  type RouteWorkspace,
  type RouteWorkspaceRegistration,
  type TimelineReceipts,
} from "@pe/runtime";
import { Context, Effect, Option } from "effect";
import {
  HttpEffect,
  HttpRouter,
  HttpServerError,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { readdir, readFile, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { createSpaceEngineHttpHandlers } from "./local/space-engine-http.ts";
import type { SpaceEngineService } from "./local/space-engine.ts";
import { Readable } from "node:stream";
import { z } from "zod";
import { apertureStatus, saveApertureGateway } from "./aperture-gateway.ts";
import type { HomesServices } from "./home-apply.ts";
import { actCapability, actRefusal, type CapabilityActPorts } from "./capability-act.ts";
import { requireHostMount, requirePeMount } from "./command-registry.ts";
import { homesStatus, writeHomesConfig } from "./content-roots.ts";
import { workActorOf } from "./gateway-catalog.ts";
import { familySpecAsset } from "./family-spec.ts";
import type { ThreadPointerPort } from "./thread-pointers.ts";
import { resolveHostVersion } from "./host-lifecycle.ts";
import {
  InvalidRead,
  doorProblemJson,
  refusalHeaders,
  refusalJson,
  isDoorFailure,
} from "./http-problems.ts";
import { readThreadWork, type NavigationSources } from "./navigation.ts";
import { PackageDiscoveryExceeded, podIconResponse, type AdmittedPackage } from "./pod-index.ts";
import { localHistory } from "./reads/history-routes.ts";
import { hostTimeline, timelineReceipts } from "./reads/work-timeline.ts";
import { type ReceiptExporter } from "./receipt-export.ts";
import { documentRowSchema, readSessionScope } from "./session-inventory.ts";
import type { ShellState } from "./shell-state.ts";

type RequestContext = Context.Context<RequestIdentity | RunRegistry>;

const callerThread = (caller: Caller) => (caller.kind === "pea" ? caller.thread : null);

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
  /** The host's state root; scene artifacts are read from `<root>/cache/space-scenes`. */
  stateRoot: string;
  /** The one Work door, over the core Work owner. */
  workspace: RouteWorkspace;
  /** The newest `host_fact.seq`, which `work.get` returns beside the Work (`/feed?after=<seq>`). */
  seq: () => number;
  navigation: NavigationSources;
  turnElementNames: (request: TurnElementNamesRequest) => Promise<TurnElementNamesObservation>;
  capabilityCatalog: Pick<CapabilityCatalogSource, "read" | "search">;
  capabilityAct: Pick<CapabilityActPorts, "hostBaseUrl" | "script" | "pages"> & {
    /** Posts a Revit command press under the pressing request's own identity (its `Writer`). */
    postRevit(
      id: string,
      target: Parameters<CapabilityActPorts["postRevit"]>[1],
      commandId: string,
      identity: RequestIdentityValue,
      parent?: string,
    ): ReturnType<CapabilityActPorts["postRevit"]>;
  };
  podIconPackages: (scope: HostSessionScope) => Promise<readonly AdmittedPackage[]>;
  revitCommandIcon: (hash: string) => Buffer | null;
  contributionRead: (key: string, sha256?: string) => unknown;
  telemetry: ReceiptExporter;
  navigationLog: (
    receipt: NavigationReceipt,
    join?: { browserSessionId?: string; requestId?: string },
  ) => void;
  readGraph: (
    request: unknown,
    headers: Headers,
    identity: RequestIdentityValue,
  ) => Promise<unknown>;
  noticesPresence: (caller: string, presence: ThreadPresence) => void;
  homesServices: Context.Context<HomesServices>;
  spaceEngine?: SpaceEngineService;
  sourceRoot?: string | null;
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

const HISTORICAL_PE_ROUTES = new Set(["reads.value", "features.get", "capabilities.list"]);
const MAX_VERIFIED_SCENE_ARTIFACTS = 512;
const DEFAULT_SCENE_CACHE_MAX_BYTES = Math.floor(1.5 * 1024 * 1024 * 1024);
const SCENE_ARTIFACT_CACHE_CONTROL = "private, max-age=31536000, immutable";

function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === "*") return true;
  for (const part of trimmed.split(",")) {
    if (part.trim().replace(/^W\//, "") === etag) return true;
  }
  return false;
}

/**
 * Startup retention cap for `<stateRoot>/cache/space-scenes`. Evicts oldest `.bin` files when total
 * size exceeds `maxBytes`. Never invoked inside GET handlers (GET routes stay strictly side-effect-free).
 */
async function pruneSpaceSceneCache(
  dir: string,
  maxBytes = DEFAULT_SCENE_CACHE_MAX_BYTES,
): Promise<number> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return 0;
  }
  const entries: { path: string; size: number; mtimeMs: number }[] = [];
  let totalBytes = 0;
  for (const name of names) {
    if (!name.endsWith(".bin")) continue;
    const path = join(dir, name);
    try {
      const info = await stat(path);
      if (!info.isFile()) continue;
      entries.push({ path, size: info.size, mtimeMs: info.mtimeMs });
      totalBytes += info.size;
    } catch {
      // File may have been removed concurrently.
    }
  }
  if (totalBytes <= maxBytes) return 0;
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let removed = 0;
  for (const entry of entries) {
    if (totalBytes <= maxBytes) break;
    try {
      await unlink(entry.path);
      totalBytes -= entry.size;
      removed += 1;
    } catch {
      // Ignore locked or already-removed files.
    }
  }
  return removed;
}

/** A Place act's refusal, in words Pea and a person can act on. */
const placeRefusal = (result: ShellActResult) =>
  result.kind !== "refused"
    ? { error: `unexpected ${result.kind}` }
    : { reason: result.reason, error: shellRefusalText(result.reason) };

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
  const work = options.workspace;
  const spaceScenesDir = join(options.stateRoot, "cache", "space-scenes");
  const spaceScenesFallbackDir = options.sourceRoot
    ? join(options.sourceRoot, ".artifacts", "pe-tools", "cache", "space-scenes")
    : null;
  const spaceScenesDirs = spaceScenesFallbackDir
    ? [spaceScenesDir, spaceScenesFallbackDir]
    : [spaceScenesDir];
  const verifiedSceneArtifacts = new Map<string, { size: number; mtimeMs: number }>();
  void pruneSpaceSceneCache(spaceScenesDir);
  const spaceEngineHandlers = options.spaceEngine
    ? createSpaceEngineHttpHandlers({
        spaceEngine: options.spaceEngine,
        runRouteEffect: options.runRouteEffect,
        spaceScenesDirs,
      })
    : {};

  async function openPlace(
    identity: PlaceOpenIdentity,
    route: string,
    document: DocumentKey | null,
    fields: Record<string, JsonValue> | undefined,
    source: NavigationReceipt["source"],
    show?: { thread: string; facing?: RouteFacing },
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
          scope: WorkKey;
          route: string;
          by: "pea" | "human";
          caller: Caller;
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
    return json(
      await options.readGraph(await request.json(), request.headers, invocation.identity),
    );
  };

  const routeHandlers: RouteHandlers = {
    ...spaceEngineHandlers,
    "reads.value": graphHandler,

    "space.scene-artifact": async ({ params, request }) => {
      const id = params.id!;
      if (!/^[a-f0-9]{64}$/.test(id)) return json({ error: "Invalid scene id" }, 400);
      const primaryPath = join(spaceScenesDir, `${id}.bin`);
      const filePath =
        existsSync(primaryPath) || !spaceScenesFallbackDir
          ? primaryPath
          : join(spaceScenesFallbackDir, `${id}.bin`);
      const etag = `"${id}"`;
      const ifNoneMatch = request.headers.get("if-none-match");
      try {
        const info = await stat(filePath);
        if (!info.isFile()) {
          verifiedSceneArtifacts.delete(id);
          return json(
            { error: "Scene artifact unavailable; capture it again from its document" },
            404,
          );
        }
        const cached = verifiedSceneArtifacts.get(id);
        const alreadyVerified =
          cached !== undefined && cached.size === info.size && cached.mtimeMs === info.mtimeMs;
        if (alreadyVerified) {
          verifiedSceneArtifacts.delete(id);
          verifiedSceneArtifacts.set(id, cached);
          if (etagMatches(ifNoneMatch, etag)) {
            return new Response(null, {
              status: 304,
              headers: {
                "cache-control": SCENE_ARTIFACT_CACHE_CONTROL,
                etag,
              },
            });
          }
          return new Response(Readable.toWeb(createReadStream(filePath)) as unknown as BodyInit, {
            headers: {
              "content-type": "application/octet-stream",
              "content-length": String(info.size),
              "cache-control": SCENE_ARTIFACT_CACHE_CONTROL,
              etag,
            },
          });
        }
        const bytes = await readFile(filePath);
        if (createHash("sha256").update(bytes).digest("hex") !== id) {
          verifiedSceneArtifacts.delete(id);
          return json({ error: "Scene artifact integrity failed" }, 409);
        }
        if (bytes.byteLength === info.size) {
          verifiedSceneArtifacts.delete(id);
          verifiedSceneArtifacts.set(id, { size: info.size, mtimeMs: info.mtimeMs });
          if (verifiedSceneArtifacts.size > MAX_VERIFIED_SCENE_ARTIFACTS) {
            const oldest = verifiedSceneArtifacts.keys().next().value;
            if (oldest !== undefined) verifiedSceneArtifacts.delete(oldest);
          }
        }
        if (etagMatches(ifNoneMatch, etag)) {
          return new Response(null, {
            status: 304,
            headers: {
              "cache-control": SCENE_ARTIFACT_CACHE_CONTROL,
              etag,
            },
          });
        }
        return new Response(bytes, {
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(bytes.byteLength),
            "cache-control": SCENE_ARTIFACT_CACHE_CONTROL,
            etag,
          },
        });
      } catch {
        verifiedSceneArtifacts.delete(id);
        return json(
          { error: "Scene artifact unavailable; capture it again from its document" },
          404,
        );
      }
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

    "capabilities.act": async ({ body, caller, invocation }) => {
      const { capabilityAct } = options;
      const outcome = await actCapability(body, caller, {
        ...capabilityAct,
        postRevit: (actionId, target, commandId) =>
          capabilityAct.postRevit(
            actionId,
            target,
            commandId,
            invocation.identity,
            invocation.identity.requestId,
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

    "capabilities.find": async ({ request, url }) => {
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
        const selected = {
          bridgeSessionId: session,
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
        const catalog = await options.capabilityCatalog.read(selected, revalidate);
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

    "view.get": leasedView(async ({ url, caller }, route, _leased, conversation) => {
      const thread = conversation(url.searchParams.get("thread"));
      if (!thread) return json({ error: "thread required" }, 400);
      if (caller.kind === "pea" && caller.thread !== thread)
        return json({ error: "A Pea context may only read a view for its own conversation" }, 403);
      const places = shell.read().Places.outcome;
      const openPlaceRow =
        places.kind === "success" && Array.isArray(places.value?.places)
          ? places.value.places.find((p) => p.route === route)
          : undefined;
      if (!openPlaceRow) return json({ ok: false, error: "view unavailable", instances: [] }, 409);
      const mounted = mountedWorkKeySchema.safeParse(openPlaceRow.work);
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
    const caller: Caller = invocation.identity.caller;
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
      const { id, method, path } = requirePeMount(route.method, route.path);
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
              if (restorePoint !== historyPoint)
                return HttpServerResponse.jsonUnsafe({
                  route: requestedRoute,
                  doc: saved.doc,
                  revision: saved.revision,
                  handle: workHandle(saved.key, saved.revision),
                  // A checkpoint keeps the bare document and its revision, not the schema stamp.
                  schemaVersion: null,
                  seq: 0,
                });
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
          // Preserve 304 Not Modified across `serveDeclaredRoute`, whose `!response.ok` check
          // otherwise tries to wrap non-2xx responses in a JSON error body (invalid on 304).
          const response = yield* HttpEffect.fromWebHandler((web) => {
            let notModified: Response | undefined;
            return serveDeclaredRoute(id, route, rawParams, web, (req, params, input) =>
              handle(req, context, { id, route, params, input })
                .then((res) => {
                  if (res.status === 304) {
                    notModified = res;
                    return new Response(null, { status: 204 });
                  }
                  return res;
                })
                .catch((error) => {
                  if (error instanceof StateUnavailable)
                    return json({ error: "Could not read saved state. Try again shortly." }, 503);
                  if (!isDoorFailure(error)) throw error;
                  return Response.json(...doorProblemJson(error));
                }),
            ).then((res) => notModified ?? res);
          });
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
