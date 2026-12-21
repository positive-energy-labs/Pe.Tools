import * as Agent from "@pe/host-contracts/agent";
import { routeManifest } from "@pe/host-contracts/agent/route-manifest";
import { reveal } from "@pe/host-contracts/credential-read";
import type { Refusal } from "@pe/host-internal/refused";
import { resolveOperationIntent } from "./capability-act.ts";
import { isTsOnlyOperationKey } from "@pe/product-catalog/operations";
import { HISTORY_POINT_HEADER } from "@pe/host-core/selection";
import { nativeDispatchDeclaration, requireHostMount, requirePeMount } from "./command-registry.ts";
import { stateScope } from "./desktop-config.ts";
import { pageSeenCodes } from "./page-publication.ts";

import { httpRoutes } from "@pe/host-contracts/agent/pe-api";
import { targetHomes } from "@pe/host-internal/target-homes";
import { matchPeRoute, peClientScript, peRoutes, servePeRoute } from "@pe/product-catalog/catalog";
import {
  acquireContentRoots,
  contentHomes,
  ContentHomeUnavailable,
  contentRootsReady,
} from "./content-roots.ts";
import { HOST_RPC_DOCUMENT_FENCE_HEADER, readSessionScope } from "./session-inventory.ts";
/** Scratch Pages and admitted Pod Pages share serving and event state. See pe.js for the author API. */
import {
  HOST_CONTEXT_HEADER,
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
  HOST_RPC_ORIGIN_HEADER,
  HOST_RUNTIME_SERVICE_HEADER,
  HOST_RUNTIME_SERVICE_QUERY,
} from "@pe/host-contracts/contracts";
import { Effect, FiberSet, Option, Stream } from "effect";
import { HttpEffect, HttpRouter } from "effect/http";
import { randomUUID } from "node:crypto";
import { readFileSync, watch } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { classicRevit } from "./pages/classic.ts";

import { stateDirectory } from "@pe/host-contracts/node/service-identity";
import type { StateDirectory } from "@pe/host-contracts/storage-types";
import {
  ActionJournal,
  RequestIdentity,
  RevitFleet,
  type InProcDoor,
  type RequestIdentityValue,
} from "@pe/host-core";
import { Refused } from "@pe/host-internal/refused";
import { parse, type DefaultTreeAdapterMap } from "parse5";
import { z } from "zod";
import {
  DesktopHostConfig,
  resolveDesktopHostConfig,
  type DesktopHostConfigValue,
} from "./desktop-config.ts";
import { pairedDevice } from "./gateway-catalog.ts";
import { refusalHeaders } from "./http-problems.ts";
import { lucideSvg } from "./lucide-svg.ts";
import { PAGE_MEDIA } from "./page-artifacts.ts";
import {
  isAppPageFrame,
  mintPageDoor,
  mintPageLoad,
  OPAQUE_ORIGIN,
  PAGE_LOAD_HEADER,
  PAGE_LOAD_QUERY,
  type PageLoad,
} from "./page-identity.ts";
import {
  pageDescriptors,
  productPagesRoots,
  scratchPageDirectory,
  type PagesRoots,
} from "./page-libraries.ts";
import { PAGE_LIBRARY_SOURCES } from "./page-library-sources.ts";
import { nativeViews, type NativeViews } from "./page-native-view.ts";
import { escapeHtml, withPageKey } from "./page-publication.ts";
import { appendKvLog, readKvJson, readKvLog, stateScopeKey, writeKvJson } from "./pe-db-kv.ts";
import {
  activePackages,
  listPackages,
  PackageDiscoveryExceeded,
  packageDiscoveryTimeoutMs,
  productPodsRoots,
  projectPodIds,
  type AdmittedPackage,
  type PackageMember,
  type PodsRoots,
} from "./pod-index.ts";

import { engineDiagnostics } from "./diagnostics/diagnostic.ts";

import { documentRequestSchema, type ExecutionTarget } from "@pe/host-contracts/agent/target";

/** `needs` comes from the host's capability record, never from untrusted call input.
 * A call override never rewrites thread scope or authored work. */
const callTargetSchema = z.discriminatedUnion("needs", [
  z.strictObject({ needs: z.literal("nothing") }),
  z.strictObject({
    needs: z.literal("session"),
    target: Agent.sdkSessionSelectionSchema.optional(),
  }),
  z.strictObject({
    needs: Agent.capabilityNeedsSchema.exclude(["nothing", "session"]),
    target: documentRequestSchema.optional(),
  }),
]);
type CallTarget = z.infer<typeof callTargetSchema>;

// A roster row can report an address before it has published a fence.
const inventoryDocument = z.strictObject({
  openId: z.string().min(1),
  address: Agent.addressSchema.nullable(),
  kind: z.enum(["project", "family"]),
  key: Agent.documentKeySchema.nullable(),
  fence: Agent.openFenceSchema.nullable(),
});

const targetInventorySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("checking") }),
  z.strictObject({ kind: z.literal("failed"), message: z.string() }),
  z.strictObject({
    kind: z.literal("ready"),
    // Absence is authoritative only in a complete registry snapshot. A bridge outage keeps
    // the session here with checking/failed documents until process closure is confirmed.
    sessions: z.record(
      z.string().min(1),
      z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("checking") }),
        z.strictObject({ kind: z.literal("failed"), message: z.string() }),
        z.strictObject({
          kind: z.literal("ready"),
          // All open documents, including inactive, cloud and unsaved documents.
          values: z.array(inventoryDocument),
        }),
      ]),
    ),
  }),
]);
type TargetInventory = z.infer<typeof targetInventorySchema>;

export type TargetResolution =
  | {
      kind: "resolved";
      target: ExecutionTarget;
    }
  | { kind: "checking" }
  | { kind: "failed"; message: string }
  | {
      kind: "choose";
      reason:
        | "missing"
        | "several-targets"
        | "session-gone"
        | "document-closed"
        | "wrong-document-kind"
        | "ambiguous";
    };

/** The caller names a document. Admission separately decides whether it may write. */
function resolveCallTarget(
  call: Exclude<CallTarget, { needs: "session" }>,
  inventory: TargetInventory,
): TargetResolution {
  if (call.needs === "nothing") return { kind: "resolved", target: { kind: "host" } };
  const request = call.target;
  if (!request) return { kind: "choose", reason: "missing" };
  const result = resolveInventoryDocument(request.key, inventory, request.session);
  if (result.kind !== "resolved" || result.target.kind !== "document") return result;
  const document = locateInventoryDocument(request.key, inventory, request.session)?.doc;
  if (
    (call.needs === "family-document" && document?.kind !== "family") ||
    (call.needs === "project-document" && document?.kind !== "project")
  )
    return { kind: "choose", reason: "wrong-document-kind" };
  return result;
}

/** Every roster row that holds this key, with the session that reported it. */
const inventoryMatches = (key: Agent.DocumentKey, inventory: TargetInventory, named?: string) =>
  inventory.kind !== "ready"
    ? []
    : Object.entries(inventory.sessions).flatMap(([session, observation]) =>
        (named === undefined || session === named) && observation.kind === "ready"
          ? observation.values.filter((doc) => doc.key === key).map((doc) => ({ session, doc }))
          : [],
      );

/**
 * The one roster row a key names, with its session. Null when no row or more than one holds the
 * key: a duplicate is never settled by first match (ADR 0060).
 */
function locateInventoryDocument(
  key: Agent.DocumentKey,
  inventory: TargetInventory,
  session?: string,
) {
  const matches = inventoryMatches(key, inventory, session);
  return matches.length === 1 ? matches[0]! : null;
}

/** Resolve a key across the full roster to an act on its one open lifetime. */
function resolveInventoryDocument(
  key: Agent.DocumentKey,
  inventory: TargetInventory,
  session?: string,
): TargetResolution {
  if (inventory.kind !== "ready") return inventory;
  const matches = inventoryMatches(key, inventory, session);
  if (matches.length > 1) return { kind: "choose", reason: "ambiguous" };
  const observed =
    session === undefined
      ? Object.values(inventory.sessions)
      : [inventory.sessions[session]].filter((row) => row !== undefined);
  const unread = observed.find(
    (observation): observation is Exclude<typeof observation, { kind: "ready" }> =>
      observation.kind !== "ready",
  );
  if (unread) return unread;
  const match = matches[0];
  if (match && !match.doc.fence) return { kind: "checking" };
  return match?.doc.fence
    ? {
        kind: "resolved",
        target: {
          kind: "document",
          key,
          fence: match.doc.fence,
          ...(session === undefined ? {} : { session }),
        },
      }
    : { kind: "choose", reason: "document-closed" };
}

type PageLibraryConfig = Pick<
  DesktopHostConfigValue,
  "lane" | "executablePath" | "sourceRoot" | "serviceName"
>;

/**
 * Each library file beside its source on the dev lane, so an edit is live on the next request;
 * staged under `<exeDir>/pages` when installed (`scripts/stage-web.ts`).
 */
const assetPath = (name: string, config: PageLibraryConfig = resolveDesktopHostConfig()) => {
  const source = Object.entries(PAGE_LIBRARY_SOURCES).find(([file]) => file === name)?.[1];
  if (!source) throw Error(`Unknown Page library ${name}`);
  if (config.lane === "installed") return join(dirname(config.executablePath), "pages", name);
  return config.sourceRoot
    ? resolve(config.sourceRoot, "ts", "apps", "host", "src", source)
    : fileURLToPath(new URL(source, import.meta.url));
};

const asset = (name: string, config?: PageLibraryConfig) => {
  try {
    return readFileSync(assetPath(name, config), "utf8");
  } catch (error) {
    if (isMissing(error))
      throw Error(
        `Page library ${name} is missing; build @pe/ui first (pnpm --filter @pe/ui build)`,
      );
    throw error;
  }
};

/**
 * The doors carry the runtime that served them: the request identity gate refuses a browser API
 * request that does not name its runtime, so this host writes its own service name into pe.js,
 * as the web app's build freezes it into its module graph.
 */
const RUNTIME_SLOT = "/*pe:runtime*/ null";
let glyphProjection: string | undefined;
const pageGlyphs = () => {
  const fallback = Object.fromEntries(
    Agent.DO_CAPABILITY_KINDS.map((kind) => {
      const icon = Agent.defaultCapabilityIcon(kind);
      return [kind, "glyph" in icon ? icon.glyph : ""];
    }),
  );
  const names = new Set([...Object.values(fallback), ...routeManifest.map((route) => route.icon)]);
  return JSON.stringify({
    fallback,
    assets: Object.fromEntries([...names].map((name) => [name, lucideSvg(name, 16)])),
  });
};
const servedPe = (config: PageLibraryConfig = resolveDesktopHostConfig()) => {
  const source = asset("pe.js", config);
  if (!source.includes(RUNTIME_SLOT)) throw Error(`pe.js must hold one \`${RUNTIME_SLOT}\` slot`);
  const rendered = source
    .replace("/*pe:client*/ null", peClientScript())
    .replace("/*pe:glyphs*/ null", () => (glyphProjection ??= pageGlyphs()))
    .replace(
      RUNTIME_SLOT,
      JSON.stringify({
        header: HOST_RUNTIME_SERVICE_HEADER,
        query: HOST_RUNTIME_SERVICE_QUERY,
        service: config.serviceName,
        load: { header: PAGE_LOAD_HEADER, query: PAGE_LOAD_QUERY },
      }),
    );
  const unfilled = rendered.match(/\/\*pe:[^*]+\*\/\s*null\b/);
  if (unfilled) throw Error(`Unfilled pe.js slot: ${unfilled[0]}`);
  return rendered;
};

/** A host library by URL, or null: serving and publication read the same bytes. */
export const pageLibrary = (path: string, config?: PageLibraryConfig): string | null => {
  if (path === "/pages/pe.js") return servedPe(config);
  if (path === "/pages/pe.css")
    return `${asset("ui/pe-ui.css", config)}\n${asset("pe.css", config)}`;
  if (path === "/pages/revit.js") return classicRevit(asset("revit.js", config));
  const file = path.slice("/pages/".length);
  return Object.hasOwn(PAGE_LIBRARY_SOURCES, file) ? asset(file, config) : null;
};

/** One file segment: a leading dot is refused, so editor droppings stay private. */
/**
 * Every document a Host read's args name, at any depth: a `target`, `document` or `doc` string (a
 * Work binding's `target` among them) and an execution target's `{ kind: "document", key }`.
 */
const documentsNamedIn = (args: unknown): string[] => {
  if (Array.isArray(args)) return args.flatMap(documentsNamedIn);
  if (typeof args !== "object" || args === null) return [];
  const record = args as Record<string, unknown>;
  return [
    ...(record.kind === "document" && typeof record.key === "string" ? [record.key] : []),
    ...Object.entries(record).flatMap(([field, value]) =>
      typeof value !== "string"
        ? documentsNamedIn(value)
        : ["target", "document", "doc"].includes(field)
          ? [value]
          : [],
    ),
  ];
};

const SEGMENT = /^[a-z0-9_-][a-z0-9_.-]*$/i;
const HEARTBEAT_MS = 15_000;
const isMissing = (error: unknown) => (error as { code?: string } | null)?.code === "ENOENT";

const pageEventRowSchema = z.object({
  seq: z.number(),
  at: z.string(),
  origin: z.string(),
  /** The document of the Place that wrote it (ADR 0062): two Places of one Page share one log. */
  document: Agent.documentKeySchema.nullable().default(null),
  event: z.unknown(),
});
export type PageEventRow = z.infer<typeof pageEventRowSchema>;
const lastSeq = (rows: readonly PageEventRow[]) => rows.at(-1)?.seq ?? 0;
/** One `GET /pages` row; `pod` is the package id when an admitted package contributes the page. */
export type PageRow = {
  slug: string;
  /** The Page key: `page:@pages/<slug>`, or the package's `page:@<id>/pages/<page>`; null when the folder has none. */
  key: string | null;
  title: string;
  /** Null when the folder has no key (an unsafe or case-colliding name). */
  url: string | null;
  /** Null for a packaged Page. */
  modifiedAt: string | null;
  pod: string | null;
};
type Listener = (row: PageEventRow) => void;
/** A named push on a page's stream that is not a log row: `file`. */
type Signal = (event: "file", data: unknown) => void;

/** One open document as the bridge lists it. */
type LiveDocument = {
  openId: string;
  key?: string | null;
  fence?: Agent.OpenFence | null;
  title: string;
  address?: string | null;
  isFamilyDocument: boolean;
  isActive: boolean;
};
const CATALOGUE = peRoutes["capabilities.find"].path;
const capabilityActPath = httpRoutes["capabilities.act"].path;
const placesPath = httpRoutes["places.get"].path;
const readsValuePath = peRoutes["reads.value"].path;
type PageForward =
  | "/call"
  | typeof readsValuePath
  | typeof capabilityActPath
  | typeof placesPath
  | `${typeof CATALOGUE}?${string}`
  | `/actions?${string}`;
type PageCatalogScope = { documentKey?: Agent.DocumentKey; bridgeSessionId?: string };
/** The catalog's own change publications for one document scope (the store behind `capabilities.find`). */
type CatalogObserver = (notify: () => void, scope: PageCatalogScope) => () => void;
let pageCatalog: CatalogObserver | undefined;
/** Bound at boot by the service that owns the catalog store, as `bindControl` binds its sources. */
export const bindPageCatalog = (observe: CatalogObserver) => {
  pageCatalog = observe;
};
/** A connected Revit; `documents` is null while its state has not arrived. */
type LiveSession = { session: string; documents: readonly LiveDocument[] | null };
/** What the page doors need from the running host; tests hand in their own. */
export type PageLive = {
  sessions(): Promise<readonly LiveSession[]>;
  writeDiagnostic?(entry: Effect.Effect<void>): Promise<void>;
  subscribeInventory?(notify: () => void): () => void;
  /**
   * One request into this host's in-process Pe door, carrying the request's real `RequestIdentity`:
   * a POST to `/call` or the Do resolver, or (no body) a GET read of the capability catalogue or `/actions` with its query.
   */
  forward(
    path: PageForward,
    headers: Record<string, string>,
    body?: unknown,
    identity?: RequestIdentityValue,
  ): Promise<Response>;
  /** The catalog's changes for one document, which a Page's event stream carries as `catalog`. */
  subscribeCatalog?(scope: PageCatalogScope, notify: () => void): () => void;
};
/** Host-side publisher backing `POST /pe/pages/publish`. */
export interface PagePublisher {
  readonly publish: (
    input: unknown,
    identity: RequestIdentityValue,
  ) => Promise<Agent.ActionReceipt>;
}
const noLive: PageLive = {
  sessions: async () => [],
  forward: async () => problem(503, "this host has no Revit composition"),
};

/** Two exact openings of one key are the same act only when their fences agree: a reopen is another. */
const sameAct = (
  held: Agent.DocumentActTarget | undefined,
  current: Agent.DocumentActTarget | null,
) =>
  !!held && !!current && held.key === current.key && Agent.sameOpenFence(held.fence, current.fence);
/** The exact opening a key resolved to. A resolution that names no fence names no opening. */
const lifetimeOf = (resolution: TargetResolution): Agent.DocumentActTarget | null =>
  resolution.kind === "resolved" &&
  resolution.target.kind === "document" &&
  "fence" in resolution.target
    ? { key: resolution.target.key, fence: resolution.target.fence }
    : null;

const callBodySchema = peRoutes["page.call"].body;
const actBodySchema = peRoutes["page.act"].body;

const inventoryOf = (sessions: readonly LiveSession[]): TargetInventory => ({
  kind: "ready",
  sessions: Object.fromEntries(
    sessions.map(({ session, documents }) => [
      session,
      documents === null
        ? { kind: "checking" as const }
        : {
            kind: "ready" as const,
            values: documents.map((doc) => ({
              openId: doc.openId,
              address: Agent.addressSchema.safeParse(doc.address).data ?? null,
              key: Agent.documentKeySchema.safeParse(doc.key).data ?? null,
              fence: doc.fence ?? null,
              kind: doc.isFamilyDocument ? ("family" as const) : ("project" as const),
            })),
          },
    ]),
  ),
});

/**
 * A Page door's document, from its request (ADR 0062): the key of the Page's address, resolved as
 * Pea's calls are. No key is the host: a document op then gets the resolver's own `choose: missing`
 * at `/call` or `/actions`. An `expectedDocument` narrows the key to that exact opening.
 */
function resolvePageTarget(
  key: Agent.DocumentKey | undefined,
  sessions: readonly LiveSession[],
  act?: Agent.DocumentActTarget,
): TargetResolution {
  if (key === undefined) return { kind: "resolved", target: { kind: "host" } };
  const inventory = inventoryOf(
    act
      ? sessions.map((session) => ({
          ...session,
          documents:
            session.documents?.filter(
              (doc) =>
                doc.key !== act.key || (!!doc.fence && Agent.sameOpenFence(doc.fence, act.fence)),
            ) ?? null,
        }))
      : sessions,
  );
  const resolved = resolveCallTarget(
    { needs: "document", target: { kind: "document", key } },
    inventory,
  );
  // The Do resolver routes a document act to its Revit by the session the inventory names.
  const match =
    resolved.kind === "resolved" && resolved.target.kind === "document"
      ? locateInventoryDocument(key, inventory)
      : undefined;
  return match && resolved.kind === "resolved" && resolved.target.kind === "document"
    ? { ...resolved, target: { ...resolved.target, session: match.session } }
    : resolved;
}

const fromAppOrigin = (request: Request) =>
  isAppPageFrame(request.headers.get("sec-fetch-site"), request.headers.get("sec-fetch-dest"));

function fromRevitView(
  caller: Agent.Caller,
  request: Request,
  views: ReturnType<typeof nativeViews>,
) {
  if (
    request.method !== "GET" ||
    (caller.kind !== "human" && caller.kind !== "anonymous") ||
    request.headers.get("origin") === OPAQUE_ORIGIN
  )
    return null;
  const path = new URL(request.url).pathname;
  if (!/^\/pages\/[^/]+\/$/.test(path)) return null;
  const view = views.read(request);
  const destination = request.headers.get("sec-fetch-dest");
  if (
    !view ||
    (view.surface === "revit-strip"
      ? destination !== "document"
      : caller.kind !== "human" || destination !== "iframe" || !fromAppOrigin(request))
  )
    return null;
  const { id, surface, session } = view;
  return { id, surface, session };
}

// ADR 0062 rule 7: the browser's caller comes from callerOf. A native document navigation
// presents the credential of the view the local operator registered, even on its first load.
const fromPersonsSurface = (caller: Agent.Caller, request: Request, view: PageLoad["view"]) =>
  (caller.kind === "human" && fromAppOrigin(request)) || view?.surface === "revit-strip";

/** A receipt whose target is not a document: what a Page loaded on no document acted on. */
const onNoDocument = (row: unknown) =>
  !(
    typeof row === "object" &&
    row !== null &&
    "target" in row &&
    typeof row.target === "object" &&
    row.target !== null &&
    "kind" in row.target &&
    row.target.kind === "document"
  );

/** The host-stamped origin of a row; never a header. */
const originOf = (caller: Agent.Caller) =>
  caller.kind === "page" ? "page" : caller.kind === "human" ? "person" : "agent";

/** Authored content, never machine state: resolved from the current request's Page directory. */
async function pageAgentDeclarations(pageDir: string) {
  const file = join(resolve(pageDir), "index.html");
  try {
    const blocks: DefaultTreeAdapterMap["element"][] = [];
    const visit = (node: DefaultTreeAdapterMap["node"]) => {
      if (
        "tagName" in node &&
        node.attrs.some((attr) => attr.name === "id" && attr.value === "pe-agent")
      )
        blocks.push(node);
      if ("childNodes" in node) node.childNodes.forEach(visit);
    };
    visit(parse(await readFile(file, "utf8")));
    const [block] = blocks;
    if (!block) return {};
    if (
      blocks.length !== 1 ||
      block.tagName !== "script" ||
      !block.attrs.some((attr) => attr.name === "type" && attr.value === "application/json")
    )
      throw Error('expected one <script type="application/json" id="pe-agent">');
    return z
      .record(
        z.string().min(1),
        z
          .string()
          .regex(/\S/)
          .regex(/^[^\r\n]+$/),
      )
      .parse(
        JSON.parse(block.childNodes.map((node) => ("value" in node ? node.value : "")).join("")),
      );
  } catch (error) {
    throw Error(
      `Invalid pe-agent declaration in Page file ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * One Page's log and text projection. They are machine state (ADR 0037 rule 6) stored in `pe.db`
 * `kv`, never in the Page's own folder in a home. Appends are serial per page.
 */
const PAGE_EVENTS_NS = "page-events";
const PAGE_TEXT_NS = "page-text";
export class PageState {
  private readonly listeners = new Set<Listener>();
  private readonly signals = new Set<Signal>();
  private readonly scope: string;
  private pageDir: string;
  private unwatch: (() => void) | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(
    pageDir: string,
    private readonly storage: StateDirectory,
  ) {
    this.pageDir = resolve(pageDir);
    this.scope = stateScopeKey(storage);
  }
  /**
   * Rebind when a canonical slug resolves to a new folder (e.g., relocated across homes).
   * Closes the old watcher and watches the new folder if any SSE stream is active, keeping all
   * subscribers attached.
   */
  rebind(pageDir: string) {
    const next = resolve(pageDir);
    if (this.pageDir === next && (this.unwatch !== null || this.signals.size === 0)) return;
    this.pageDir = next;
    const previous = this.unwatch;
    this.unwatch = null;
    previous?.();
    if (this.signals.size) this.unwatch = this.watch();
  }
  async rows(): Promise<PageEventRow[]> {
    return readKvLog(this.storage, PAGE_EVENTS_NS, this.scope, pageEventRowSchema);
  }
  append(
    event: unknown,
    origin: string,
    document: Agent.DocumentKey | null,
  ): Promise<PageEventRow> {
    const job = this.queue.then(async () => {
      // After the last row that reads, not a count: a line left out must not hand its number out twice.
      const projectionSeq = this.projection()?.seq ?? 0;
      const row = appendKvLog(
        this.storage,
        PAGE_EVENTS_NS,
        this.scope,
        pageEventRowSchema,
        (last) => {
          const seq = Math.max(last, projectionSeq) + 1;
          return {
            seq,
            value: { seq, at: new Date().toISOString(), origin, document, event },
          };
        },
      );
      for (const listen of this.listeners) listen(row);
      return row;
    });
    this.queue = job.catch((error) => {
      console.error("pages-route: asynchronous operation failed", error);
      return undefined;
    });
    return job;
  }
  projection() {
    return (
      readKvJson(this.storage, PAGE_TEXT_NS, this.scope, peRoutes["page.text"].body.nullable()) ??
      null
    );
  }
  async writeText(value: z.infer<(typeof peRoutes)["page.text"]["body"]>) {
    const seq = lastSeq(await this.rows());
    if (value.seq > seq || value.seq < (this.projection()?.seq ?? 0)) return false;
    writeKvJson(this.storage, PAGE_TEXT_NS, this.scope, value, peRoutes["page.text"].body);
    return true;
  }
  follow(listen: Listener) {
    this.listeners.add(listen);
    return () => this.listeners.delete(listen);
  }
  signal: Signal = (event, data) => {
    for (const hear of this.signals) hear(event, data);
  };
  /**
   * Named pushes while a stream is open. The page folder is watched only then: a change to any
   * file outside a dot-folder is `file`, so a stale tab reloads without polling its own file.
   */
  hear(signal: Signal) {
    this.signals.add(signal);
    if (!this.unwatch) this.unwatch = this.watch();
    return () => {
      this.signals.delete(signal);
      if (this.signals.size || !this.unwatch) return;
      this.unwatch();
      this.unwatch = null;
    };
  }
  private watch() {
    const pending = new Map<string, ReturnType<typeof setTimeout>>();
    try {
      const watcher = watch(this.pageDir, { recursive: true }, (_kind, name) => {
        const path = name?.toString().replaceAll("\\", "/");
        if (!path || path.split("/").some((segment) => segment.startsWith("."))) return;
        // One write is several OS events; one push per path settles them.
        clearTimeout(pending.get(path));
        pending.set(
          path,
          setTimeout(() => (pending.delete(path), this.signal("file", { path })), 50),
        );
      });
      watcher.on("error", () => watcher.close());
      return () => {
        for (const timer of pending.values()) clearTimeout(timer);
        watcher.close();
      };
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }
}

/**
 * Every Page file is served sandboxed (ADR 0062): a Page document gets an opaque origin wherever it
 * loads, so the browser never sends it the person's cookie and it cannot script the app. Its own
 * requests carry no Referer either (Chromium, 2026-11-30), so the host names the Page by the load it
 * mints into each served document (`mintPageLoad`). Same-origin Pages were not a boundary (ADR 0017
 * rule 7); with held acts the only gate left, a Page that could pass as the person could release one.
 */
const PAGE_ISOLATION = {
  "content-security-policy":
    "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads; frame-ancestors 'self'",
} as const;

const json = (body: unknown, status = 200) => Response.json(body, { status });
const problem = (status: number, message: string) => json({ error: message, message }, status);

/** The resolved file must stay inside the admitted directory, even through junctions or symlinks. */
async function readPageFile(directory: string, segments: readonly string[]) {
  try {
    const actual = await realpath(join(directory, ...segments));
    const within = relative(directory, actual);
    if (!within.startsWith("..") && !isAbsolute(within)) return await readFile(actual);
  } catch (error) {
    if (!isMissing(error) && (error as { code?: string }).code !== "EISDIR") throw error;
  }
  return null;
}

const pageFileBytes = (bytes: BodyInit | null, extension: string) =>
  new Response(bytes, {
    headers: {
      "content-type": PAGE_MEDIA[extension] ?? "application/octet-stream",
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
      ...PAGE_ISOLATION,
    },
  });

/** A door refusal, the shape `/actions` answers: 403, named, never dispatched. */
const refused = (refusal: Refusal) =>
  Response.json(
    { error: refusal.reason, message: refusal.reason, refusal, notDispatched: true },
    { status: 403, headers: refusalHeaders(refusal.code) },
  );
/** A key that names no one open document (or not yet): 409 with the resolver's own words. */
const unresolved = (door: string, resolution: Exclude<TargetResolution, { kind: "resolved" }>) => {
  const why =
    resolution.kind === "choose"
      ? `choose: ${resolution.reason}`
      : resolution.kind === "failed"
        ? `failed: ${resolution.message}`
        : "checking";
  const message = `Refused at ${door}: the Page's document is not one open document (${why}).`;
  return json({ error: message, message, resolution, notDispatched: true }, 409);
};

/** A catalog row's `op:<key>` (what `pe.find` answers) names the operation `<key>`. */
const bareOp = (key: string) => key.replace(/^op:/, "");
type DiscoveryWait = { done(): void; readonly expired: boolean };

/**
 * One process-wide PageState registry keyed by state root + canonical Page slug (never by
 * directory path or root-keyed handler caches), so every handler / project pointer targeting the
 * same canonical slug shares one event queue, one SSE subscriber set, and one folder watcher.
 */
const pageStates = new Map<string, PageState>();

/**
 * The pages handler over the Pages root and the Pods root: a plain web handler, so tests need no
 * server and SSE is a ReadableStream. No pods root means no pod pages.
 */
export function createPagesHandler(
  root: PagesRoots,
  pods?: PodsRoots,
  live: PageLive = noLive,
  publisher?: PagePublisher,
  /** Where Page state lives: one folder per slug under the machine state root, never in a home. */
  storedInput?: StateDirectory,
  /** The project home of the document the request works on: its project Pods are admitted too. */
  projectPointer?: string | null,
  views = nativeViews(),
  config?: DesktopHostConfigValue,
) {
  const stored: StateDirectory =
    storedInput ??
    (() => {
      const state = (config ?? resolveDesktopHostConfig()).stateTree();
      return stateScope(state, state.pages);
    })();
  const sessionsFor = async (caller: Agent.Caller) => {
    const session = caller.kind === "page" ? caller.load?.view?.session : undefined;
    const sessions = await live.sessions();
    return session ? sessions.filter((entry) => entry.session === session) : sessions;
  };

  /** One budget covers listing and lifecycle; a late listing must not start another wait. */
  const pagePackages = async (
    id?: string,
    requestWait?: DiscoveryWait,
  ): Promise<AdmittedPackage[]> => {
    if (!pods) {
      requestWait?.done();
      return [];
    }
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(new PackageDiscoveryExceeded(pods));
      }, packageDiscoveryTimeoutMs);
    });
    const discover = async () => {
      const listing = await listPackages({ podsRoots: pods, packageId: id });
      if (expired || requestWait?.expired) return [];
      return activePackages(
        listing.packages.filter((pod) => id === undefined || pod.id === id),
        pods,
        projectPointer ? await projectPodIds(projectPointer) : [],
      );
    };
    try {
      const listing = await Promise.race([discover(), timeout]);
      requestWait?.done();
      return listing;
    } finally {
      clearTimeout(timer);
    }
  };
  /**
   * Where a slug's folder is: `<root>/<slug>`, or for `<id>--<page>` the folder of the one admitted
   * package with that id that contributes `pages/<page>` (a duplicated id contributes nothing).
   * `state` is the Page's state folder, named by its slug alone: a Page id is unique across homes,
   * so no key names a home. A scratch slug matches its folder in any casing, so the folder's own
   * name is the one spelling.
   */
  const dirOf = async (slug: string, requestWait?: DiscoveryWait) => {
    const [id, page, ...more] = slug.split("--");
    if (page === undefined) {
      requestWait?.done(); // Scratch Pages have no Pod discovery wait.
      const found = await scratchPageDirectory(slug, root);
      return found && { ...found, slug: basename(found.dir), pod: null };
    }
    if (more.length || !pods) return null;
    for (const pod of await pagePackages(id, requestWait)) {
      const row = pod.contributions.find(
        (one) => one.kind === "page" && one.path === `pages/${page}`,
      );
      if (pod.id === id && row)
        return {
          dir: join(pod.directory, row.path),
          slug,
          pod: pod.id,
          key: row.key,
          exists: true,
          // A Pod kept from a failed re-read serves what it admitted: its folder may now hold another Pod.
          kept: pod.rereadFailure ? { prefix: row.path, members: pod.members } : undefined,
        };
    }
    return null;
  };
  /** By canonical slug: every handler and relocated folder shares one live PageState. */
  const stateOf = (where: { dir: string; slug: string; exists: boolean }) => {
    const key = `${resolve(stored.path)}\0${where.slug}`;
    let state = pageStates.get(key);
    if (!state) {
      state = new PageState(where.dir, stateDirectory(stored, where.slug));
      pageStates.set(key, state);
    } else if (where.exists) {
      state.rebind(where.dir);
    }
    return state;
  };
  /** `GET /pages`: the one Page projection, as rows: scratch newest first, then packaged by key. */
  const list = async (requestWait?: DiscoveryWait): Promise<PageRow[]> =>
    (await pageDescriptors(await pagePackages(undefined, requestWait), root)).map((page) => ({
      slug: page.slug,
      key: page.key,
      title: page.title,
      url: page.openUrl,
      modifiedAt: page.modifiedAt,
      pod: page.pod,
    }));

  function listPage(pages: PageRow[]) {
    const rows = pages.length
      ? pages
          .map(
            (p) =>
              `<li>${p.url ? `<a href="${p.url}">${escapeHtml(p.title)}</a>` : `${escapeHtml(p.title)} <small>not a Page until its folder is renamed</small>`} <code>${escapeHtml(p.slug)}</code>${p.pod ? ` <small>pod ${escapeHtml(p.pod)}</small>` : ""} ${p.modifiedAt ? ` <small>${escapeHtml(p.modifiedAt.slice(0, 16).replace("T", " "))}</small>` : ""}</li>`,
          )
          .join("\n")
      : `<li><em>none yet</em></li>`;
    return new Response(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Pages</title><link rel="stylesheet" href="/pages/pe.css"></head>
<body style="padding:24px;max-width:720px"><h1>Pages</h1>
<p>Every folder under <code>${escapeHtml([root].flat().join(", "))}</code> with an <code>index.html</code>, newest first${pods ? `, and every <code>pages/&lt;page&gt;</code> inside a pod under <code>${escapeHtml([pods].flat().join(", "))}</code> as <code>&lt;pod&gt;--&lt;page&gt;</code>` : ""}. Doors: <a href="/pages/pe.js">pe.js</a> · <a href="/pages/pe.css">pe.css</a> · <a href="/pages/revit.js">revit.js</a>.</p>
<ul>${rows}</ul>
<h2>Make one</h2>
<p>A page is a folder with an <code>index.html</code>; a pod carries pages in its <code>pages/</code> folder. Three lines give it Revit and a shared log:</p>
<pre>&lt;link rel="stylesheet" href="/pages/pe.css"&gt;
&lt;script src="/pages/pe.js"&gt;&lt;/script&gt;
&lt;script&gt;
  const k = await pe.state({ reduce, base: {}, render, describe });
  await pe.do("revit.context.show-elements", { elementIds: [1234] });   // pe.find, pe.read, pe.do: Pea's doors
  await pe.script("./checks/census.csx");                      // C# beside the page; pe.picture, pe.diff, pe.reading
&lt;/script&gt;</pre>
<p>Agents reach the same log at <code>GET /pages/&lt;slug&gt;/state</code> (<code>events</code>, <code>text</code>, <code>textSeq</code> and <code>agent</code>) and <code>POST /pages/&lt;slug&gt;/events</code>. The header of <a href="/pages/pe.js">pe.js</a> is the whole reference.</p>
</body></html>`,
      { headers: { "content-type": "text/html; charset=utf-8" } },
    );
  }

  async function file(
    slug: string,
    dir: string,
    page: string,
    segments: string[],
    target: Agent.DocumentKey | null,
    caller: Agent.Caller,
    request: Request,
    view: PageLoad["view"],
    kept?: { prefix: string; members: readonly PackageMember[] },
    readOnly = true,
  ) {
    if (!segments.every((s) => SEGMENT.test(s)))
      return problem(400, "that is not a page file path");
    const path = join(dir, ...segments);
    try {
      const member = kept?.members.find((one) => one.path === [kept.prefix, ...segments].join("/"));
      const raw = kept
        ? member && Buffer.from(member.bytes)
        : await readPageFile(await realpath(dir), segments);
      if (!raw) return missing();
      const extension = extname(path).toLowerCase();
      if (extension !== ".html") return pageFileBytes(raw, extension);
      const mints = fromPersonsSurface(caller, request, view);
      if (!mints && caller.kind !== "human" && caller.kind !== "page")
        return refused({
          code: "context.missing",
          door: `/pages/${slug}/`,
          reason: `A Page document is served into the person's app; open /page?page=${slug} there.`,
        });
      if (request.method === "HEAD") return pageFileBytes(null, extension);
      const load = mints ? mintPageLoad(page, target, undefined, view, readOnly) : undefined;
      return pageFileBytes(
        withPageKey(
          raw.toString("utf8"),
          page,
          load === undefined ? undefined : reveal(load),
          mints ? view?.surface : undefined,
        ),
        extension,
      );
    } catch (error) {
      if (isMissing(error)) return missing();
      throw error;
    }

    function missing() {
      return problem(
        404,
        segments.length === 1 && segments[0] === "index.html"
          ? `no page ${slug}: a page is a folder ${dir} holding an index.html`
          : `no ${segments.join("/")} in page ${slug}`,
      );
    }
  }

  function sse(
    request: Request,
    state: PageState,
    after: number,
    endsAt?: number,
    catalog?: (notify: () => void) => () => void,
  ) {
    const encoder = new TextEncoder();
    const frame = (row: PageEventRow) =>
      encoder.encode(`id: ${row.seq}\ndata: ${JSON.stringify(row)}\n\n`);
    let stop = () => {};
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode(": open\n\n"));
        let last = after;
        const send = (row: PageEventRow) => {
          if (row.seq <= last) return;
          last = row.seq;
          controller.enqueue(frame(row));
        };
        // Buffer live rows until replay finishes: a newer row must not skip an unseen prefix.
        const pending: PageEventRow[] = [];
        let replayed = false;
        const unfollow = state.follow((row) => (replayed ? send(row) : pending.push(row)));
        const unhear = state.hear((event, data) => {
          if (event === "file")
            controller.enqueue(encoder.encode(`event: file\ndata: ${JSON.stringify(data)}\n\n`));
        });
        // A Page's catalog changed (its document's sources, rows or availability): pe.js starts a new answer.
        const uncatalog =
          catalog?.(() => controller.enqueue(encoder.encode("event: catalog\ndata: {}\n\n"))) ??
          (() => {});
        // A named heartbeat, so pe.js can tell a quiet stream from a dead one (a browser's own
        // EventSource retry was seen to never fire after a dev host restart, 2026-10-04).
        const beat = setInterval(
          () => controller.enqueue(encoder.encode("event: ping\ndata: {}\n\n")),
          HEARTBEAT_MS,
        );
        // A Page's stream lives no longer than its load; the Page must reload for a new one.
        const ended =
          endsAt === undefined ? undefined : setTimeout(() => stop(), endsAt - Date.now());
        stop = () => {
          last = Infinity;
          request.signal.removeEventListener("abort", stop);
          clearInterval(beat);
          clearTimeout(ended);
          unfollow();
          unhear();
          uncatalog();
          try {
            controller.close();
          } catch (error) {
            console.warn("ts/apps/host/src/pages-route.ts: fallback after failure", error);
            /* already closed by the consumer */
          }
        };
        // Listen before the replay's await: an abort during it still closes the folder watcher.
        request.signal.addEventListener("abort", stop);
        if (request.signal.aborted) stop();
        for (const row of await state.rows()) send(row);
        for (const row of pending.sort((a, b) => a.seq - b.seq)) send(row);
        replayed = true;
      },
      cancel() {
        stop();
      },
    });
    return new Response(body, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      },
    });
  }

  /** One crossing as the page, under a context minted for this request and retired after it. */
  async function cross(
    signal: AbortSignal,
    page: string,
    path: PageForward,
    headers: Record<string, string>,
    body?: unknown,
    identity?: RequestIdentityValue,
  ) {
    signal.throwIfAborted();
    const initiator = identity?.caller.kind === "pea" ? identity.caller : undefined;
    const minted = mintPageDoor(page, initiator);
    signal.addEventListener("abort", minted.retire, { once: true });
    const forwardIdentity: RequestIdentityValue = {
      requestId: identity?.requestId ?? randomUUID(),
      caller: minted.caller,
      readOnly: identity?.readOnly ?? true,
    };
    try {
      return await live.forward(
        path,
        { ...headers, [HOST_CONTEXT_HEADER]: reveal(minted.token), [HOST_RPC_ORIGIN_HEADER]: page },
        body,
        forwardIdentity,
      );
    } finally {
      signal.removeEventListener("abort", minted.retire);
      minted.retire();
    }
  }

  /** Search and its observer address the same catalog entry as Pea and the app. */
  async function catalogScope(
    documentKey: Agent.DocumentKey | null,
    caller: Agent.Caller,
  ): Promise<PageCatalogScope> {
    if (caller.kind === "page" && caller.load?.view)
      return {
        documentKey: documentKey ?? undefined,
        bridgeSessionId: caller.load.view.session,
      };
    if (!documentKey) return {};
    const resolution = resolvePageTarget(documentKey, await sessionsFor(caller));
    const target = resolution.kind === "resolved" ? resolution.target : undefined;
    return {
      documentKey,
      bridgeSessionId: target?.kind === "document" ? target.session : undefined,
    };
  }

  function followCatalog(
    document: Agent.DocumentKey | null,
    scope: PageCatalogScope,
    caller: Agent.Caller,
    notify: () => void,
  ) {
    let unsubscribe = live.subscribeCatalog?.(scope, notify);
    let revision = 0;
    const stopInventory = document
      ? live.subscribeInventory?.(() => {
          const requested = ++revision;
          void catalogScope(document, caller)
            .then((next) => {
              if (requested !== revision || next.bridgeSessionId === scope.bridgeSessionId) return;
              unsubscribe?.();
              scope = next;
              unsubscribe = live.subscribeCatalog?.(scope, notify);
              notify();
            })
            .catch((error) => console.error("Could not resolve the Page catalog scope", error));
        })
      : undefined;
    return () => {
      revision++;
      stopInventory?.();
      unsubscribe?.();
    };
  }

  /**
   * A Page's catalogue search and its own acts' outcomes, on its own paths: its load works nowhere
   * else (ADR 0062 rule 3). Each crosses as the Page, so `/actions` answers only this Page's acts.
   */
  async function lookup(
    verb: "find" | "actions",
    slug: string,
    page: string,
    url: URL,
    caller: Agent.Caller,
    signal: AbortSignal,
    identity: RequestIdentityValue,
  ) {
    const at = `/pages/${slug}/${verb}`;
    const host = verb === "find" ? CATALOGUE : "/actions";
    if (caller.kind !== "page" || !caller.load)
      return refused({
        code: caller.kind === "anonymous" ? "context.missing" : "grant.context-cannot-hold",
        door: at,
        reason: `Refused at ${at}: only this Page reads through it; anyone else reads ${host}.`,
      });
    const query = new URLSearchParams(url.searchParams);
    query.delete(PAGE_LOAD_QUERY);
    query.delete(HOST_RUNTIME_SERVICE_QUERY);
    const document = caller.load.document;
    // The catalogue answers for the load's document, as every other door of the Page does.
    if (verb === "find") {
      query.delete("target");
      query.delete("session");
      query.delete("sdk");
      const scope = await catalogScope(document, caller);
      if (scope.documentKey) query.set("target", scope.documentKey);
      if (scope.bridgeSessionId) query.set("session", scope.bridgeSessionId);
      // The answer names the exact opening it was read for, from the host's own inventory, as
      // `/call` does: a Page's buttons then need no Revit read (`revit.context.summary`) per change.
      // Only an opening in the searched session that stood before and after the search is named;
      // otherwise the Page reads its opening itself.
      const openingIn = async () => {
        if (!document) return null;
        const resolution = resolvePageTarget(document, await sessionsFor(caller));
        const session =
          resolution.kind === "resolved" && resolution.target.kind === "document"
            ? resolution.target.session
            : undefined;
        return session && session === scope.bridgeSessionId ? lifetimeOf(resolution) : null;
      };
      const before = await openingIn();
      const response = await cross(signal, page, `${host}?${query}`, {}, undefined, identity);
      const opening = before && response.ok ? await openingIn() : null;
      if (!opening || !sameAct(before ?? undefined, opening)) return response;
      const headers = new Headers(response.headers);
      headers.set("x-pe-resolved-document-key", encodeURIComponent(opening.key));
      headers.set("x-pe-resolved-fence", encodeURIComponent(JSON.stringify(opening.fence)));
      return new Response(response.body, { status: response.status, headers });
    }
    // So do its act outcomes (review 3): `/actions` reads the session scope's document, as the
    // call door sends it. On no document a Page acts on the host, so it sees only those acts.
    // Only what pe.js sends crosses (review 4): `/actions?output=` answers an act's stored files
    // by owner alone, with no document, so it is not this door's.
    const outcomes = new URLSearchParams(
      ["id", "wait"].flatMap((name) => {
        const value = url.searchParams.get(name);
        return value === null ? [] : [[name, value]];
      }),
    );
    const response = await cross(
      signal,
      page,
      `${host}?${outcomes}`,
      document ? { [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(document) } : {},
      undefined,
      identity,
    );
    if (document || !response.ok) return response;
    const rows: unknown = await response.json();
    return Response.json(Array.isArray(rows) ? rows.filter(onNoDocument) : rows);
  }

  const stalePageAct = (door: string) =>
    refused({
      code: "stale-fence",
      door,
      reason: "The document opening changed. Read it again before acting.",
    });

  /**
   * The document a Page request works on (ADR 0062 rule 7). A Page's own request works on the
   * document its load names and nothing else: a retarget reloads the frame, which mints a new load.
   * Anyone else (a person, Pea, a paired MCP device) names it per call, in `?target=`.
   */
  function documentOf(
    caller: Agent.Caller,
    named: string | null,
    at: string,
  ): { key: Agent.DocumentKey | undefined } | Response {
    if (caller.kind === "page") {
      if (!caller.load)
        return refused({
          code: "grant.context-cannot-hold",
          door: at,
          reason: `Refused at ${at}: a Page reaches its doors only from a document the host served.`,
        });
      const loaded = caller.load.document ?? undefined;
      if (named !== null && named !== loaded)
        return refused({
          code: "page.other-document",
          door: at,
          reason: `This Page was opened on ${loaded ?? "no document"}. Open it on ${named} to work there.`,
        });
      return { key: loaded };
    }
    if (named === null) return { key: undefined };
    const parsed = Agent.documentKeySchema.safeParse(named);
    return parsed.success ? { key: parsed.data } : problem(400, "target is a document key");
  }

  /**
   * A Page door (ADR 0062). The principal is the Page, minted from the path (ADR 0017 D11). The
   * document is `documentOf`'s: the load's for the Page itself; for a person, Pea or a paired MCP
   * device, the key it names per call (owner ruling 4), which is not authority. The forwarded
   * principal is the Page either way.
   */
  async function door(
    verb: "call" | "act",
    slug: string,
    page: string,
    request: Request,
    caller: Agent.Caller,
    identity: RequestIdentityValue,
  ) {
    const at = `/pages/${slug}/${verb}`;
    const named = new URL(request.url).searchParams.get("target");
    if (
      caller.kind === "anonymous" ||
      caller.kind === "service" ||
      (caller.kind === "external-mcp" && !pairedDevice(caller))
    )
      return refused(
        caller.kind === "anonymous"
          ? { code: "context.missing", door: at, reason: `Refused at ${at}: no caller context.` }
          : {
              code: "grant.context-cannot-hold",
              door: at,
              reason: `Refused at ${at}: a ${caller.kind} caller cannot act as a Page.`,
            },
      );
    const raw: unknown = await request.json().catch((error) => {
      console.error("pages-route: asynchronous operation failed", error);
      return undefined;
    });
    try {
      const bindDoc = (expected: Agent.DocumentActTarget | undefined) => {
        const chosen = documentOf(caller, named ?? expected?.key ?? null, at);
        if (chosen instanceof Response) return chosen;
        if (expected && chosen.key !== expected.key)
          return problem(400, "expectedDocument names another document than target");
        return chosen.key;
      };
      const viewSession =
        caller.kind === "page"
          ? caller.load?.view?.session
          : readSessionScope(Object.fromEntries(request.headers)).bridgeSessionId;
      if (verb === "call") {
        const body = callBodySchema.safeParse(raw);
        if (!body.success)
          return problem(400, "a page call is { key, request?, expectedDocument? }");
        const bare = bareOp(body.data.key);
        const readOnlyIdentity: RequestIdentityValue = {
          requestId: identity?.requestId ?? randomUUID(),
          caller,
          readOnly: true,
        };
        const decl = nativeDispatchDeclaration(bare);
        const intent = resolveOperationIntent(bare);
        // A key that names no operation is a Host read (`shell.activity`, `settings.machine`, each
        // product's readings): it runs as Pea's `route:reads.value` does, through the reads door as
        // this Page (ADR 0062 rule 3), and answers its value. No Host read returns a credential.
        if (!decl && !intent) {
          const args = body.data.request ?? {};
          if (body.data.expectedDocument)
            return problem(400, `'${bare}' selects its evidence in its request`);
          // A Page works on its address's document only, however deep a read names one (ADR 0062).
          const refusal = [null, ...documentsNamedIn(args)]
            .map((named) => documentOf(caller, named, at))
            .find((doc): doc is Response => doc instanceof Response);
          if (refusal) return refusal;
          const point = request.headers.get(HISTORY_POINT_HEADER);
          const answer = await cross(
            request.signal,
            page,
            readsValuePath,
            point ? { [HISTORY_POINT_HEADER]: point } : {},
            { read: bare, args },
            readOnlyIdentity,
          );
          return answer.ok ? Response.json((await answer.json()).value ?? null) : answer;
        }
        const axes = Agent.commandCatalogAxes[bare as keyof typeof Agent.commandCatalogAxes];
        // A host read that needs nothing (`space.query`) answers from retained evidence, Revit open
        // or closed; from a Page it never acquires (`/call` runs a Page's Space ask dated only).
        const hostRead =
          isTsOnlyOperationKey(bare) && intent?.door === "call" && intent.needs === "nothing";
        const nativeRead =
          !!decl && !!axes && (axes.effect === "Read" || axes.effect === "TransactRead");
        if (!hostRead && !nativeRead) {
          return refused({
            code: "grant.context-cannot-hold",
            door: at,
            reason: `Refused at ${at}: Page /call allows only declared Read operations, not '${bare}'.`,
          });
        }
        const expected = body.data.expectedDocument;
        const key = bindDoc(expected);
        if (key instanceof Response) return key;
        // No open document is resolved for a host read, exactly as at Pea's `/call`. It names its
        // evidence inside its request, so an expected opening has nothing to check against.
        if (hostRead && expected)
          return problem(
            400,
            `'${bare}' selects its evidence in its request, not by expectedDocument`,
          );
        if (!hostRead) {
          const resolution = resolvePageTarget(key, await sessionsFor(caller));
          if (resolution.kind !== "resolved") return unresolved(at, resolution);
          if (expected && !sameAct(expected, lifetimeOf(resolution))) return stalePageAct(at);
        }
        const response = await cross(
          request.signal,
          page,
          "/call",
          {
            ...(key && { [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(key) }),
            ...(!key && viewSession && { [HOST_RPC_BRIDGE_SESSION_HEADER]: viewSession }),
            ...(expected && {
              [HOST_RPC_DOCUMENT_FENCE_HEADER]: encodeURIComponent(JSON.stringify(expected.fence)),
            }),
            // The History side this Page views travels on, never stripped (r-host-page-door-point):
            // `/call` then refuses it as History does (local callers only; point reads only).
            ...(request.headers.has(HISTORY_POINT_HEADER) && {
              [HISTORY_POINT_HEADER]: request.headers.get(HISTORY_POINT_HEADER)!,
            }),
          },
          {
            key: bare,
            ...(body.data.request === undefined ? {} : { request: body.data.request }),
          },
          readOnlyIdentity,
        );
        if (expected && response.ok) {
          const answeredKey = response.headers.get("x-pe-resolved-document-key");
          const fence = response.headers.get("x-pe-resolved-fence");
          const answered =
            answeredKey && fence
              ? Agent.documentActTargetSchema.safeParse({
                  key: decodeURIComponent(answeredKey),
                  fence: JSON.parse(decodeURIComponent(fence)),
                }).data
              : undefined;
          if (!sameAct(answered, expected)) return stalePageAct(at);
        }
        return response;
      }
      const body = actBodySchema.safeParse(raw);
      if (!body.success)
        return problem(400, "a page act is { key, input?, id?, expectedDocument? }");
      const { input, id, opening, expectedDocument: expected } = body.data;
      const surface = caller.kind === "page" ? (caller.load?.view?.surface ?? "web") : "web";
      const key = bindDoc(expected);
      if (key instanceof Response) return key;
      // One act resolver: every Page act is a Do key, run by `capabilities.act` as this Page.
      const doKey = body.data.key.includes(":") ? body.data.key : `op:${body.data.key}`;
      const kind = Agent.doCapabilityKindOf(doKey);
      if (!kind) return problem(400, "Expected a canonical Do key");
      const opKey = kind === "op" ? doKey.slice(3) : undefined;
      const intent = opKey ? resolveOperationIntent(opKey) : undefined;
      const isRead = intent !== undefined && !intent.mutates && intent.door !== "cancel";
      const opens = kind === "tool" || kind === "page";
      const sendAct = (target: unknown, readOnly = false) => {
        const sent = Agent.capabilityActRequestSchema.safeParse({
          key: doKey,
          input,
          surface,
          ...(target !== undefined ? { target } : {}),
          id,
          opening,
        });
        if (!sent.success) return problem(400, "Invalid Do request");
        const actId = readOnly && identity ? { ...identity, readOnly: true } : identity;
        return cross(request.signal, page, capabilityActPath, {}, sent.data, actId);
      };
      const sessionTarget = viewSession
        ? { kind: "session" as const, session: viewSession }
        : undefined;
      if (key === null) {
        if (expected) return stalePageAct(at);
        if (isRead)
          return await sendAct(intent.needs === "nothing" ? { kind: "host" } : sessionTarget, true);
        if (opens)
          return opening
            ? await sendAct(sessionTarget ?? { kind: "host" })
            : problem(400, "Open the tool again from the current Page.");
        if (intent?.needs === "nothing") return await sendAct({ kind: "host" });
        if (intent?.needs === "session" && sessionTarget) return await sendAct(sessionTarget);
      } else if (opKey && !expected && !isRead && intent?.needs === "nothing")
        return await sendAct({ kind: "host" });
      const sessions = await sessionsFor(caller);
      const exact = resolvePageTarget(key, sessions, expected);
      const resolution = exact.kind === "resolved" ? exact : resolvePageTarget(key, sessions);
      if (isRead && !expected) {
        if (intent.needs === "nothing")
          return await sendAct(
            resolution.kind === "resolved" ? resolution.target : { kind: "document", key: key! },
            true,
          );
        if (intent.needs === "session")
          return await sendAct(
            resolution.kind === "resolved" && resolution.target.kind === "document"
              ? { kind: "session", session: resolution.target.session }
              : sessionTarget,
            true,
          );
        return resolution.kind !== "resolved"
          ? unresolved(at, resolution)
          : await sendAct(resolution.target, true);
      }
      if (resolution.kind !== "resolved") return unresolved(at, resolution);
      if (opens && !opening) return problem(400, "Open the tool again from the current Page.");
      if (opens && !expected) return await sendAct(resolution.target);
      if (
        (resolution.target.kind === "document" || expected) &&
        !sameAct(expected, lifetimeOf(resolution))
      )
        return stalePageAct(at);
      return await sendAct(
        expected
          ? { ...resolution.target, kind: "document" as const, ...expected }
          : resolution.target,
        isRead,
      );
    } catch (error) {
      if (error instanceof Refused) return refused(error.refusal);
      throw error;
    }
  }

  return (
    request: Request,
    requestWait?: DiscoveryWait,
    view?: PageLoad["view"],
    identity?: RequestIdentityValue,
  ) =>
    handle(
      request,
      requestWait,
      view ?? fromRevitView(identity?.caller ?? { kind: "anonymous" }, request, views),
      identity,
    ).catch((error: unknown) => {
      if (!(error instanceof PackageDiscoveryExceeded)) throw error;
      // A browser opening the Page itself (a tab, or the app's frame) has no pe.js yet to ask again, so
      // the answer is a document that says the host's words and asks again by itself.
      // ponytail: a fixed 2 s pause; each ask already spends the 5 s discovery budget before it answers.
      if (
        request.method === "GET" &&
        (request.headers.get("accept") ?? "").includes("text/html") &&
        !matchPeRoute("GET", new URL(request.url).pathname)
      )
        return new Response(
          `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="2"><title>Waiting for the Pods folder</title><p role="status" style="margin:0;padding:8px 12px;background:#374151;color:#fff;font:13px/1.4 system-ui,sans-serif;white-space:pre-wrap">waiting for the Pods folder: ${escapeHtml(error.message)}</p>`,
          {
            status: 503,
            headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
          },
        );
      // The code tells pe.js this 503 is a wait, not a refusal: it asks again by itself.
      return json({ error: error.message, message: error.message, code: error.code }, 503);
    });
  /**
   * A browser navigation opens a Page Place (ADR 0062). A registered Revit strip loads the Page
   * itself. The redirect carries the authored query and the explicitly named document.
   */
  function pagePlace(slug: string, url: URL, target: Agent.DocumentKey | null) {
    const query = Object.fromEntries(url.searchParams);
    const { target: _target, ...pageQuery } = query;
    const carry: Agent.Carry = {};
    for (const key of Agent.carryKeys) {
      const value =
        key === "target" ? Agent.documentKeyCodec.safeParse(query[key]).data : query[key]?.trim();
      if (value) carry[key] = value;
    }
    if (target) carry.target = target;
    return new Response(null, {
      status: 302,
      headers: {
        location: Agent.routeAddress("page").link(
          { page: Agent.oneName(slug), query: pageQuery },
          carry,
        ),
      },
    });
  }

  async function handle(
    request: Request,
    requestWait: DiscoveryWait | undefined,
    view: PageLoad["view"],
    requestIdentity?: RequestIdentityValue,
  ): Promise<Response> {
    const caller = requestIdentity?.caller ?? ({ kind: "anonymous" } as const);
    const effectiveIdentity: RequestIdentityValue = requestIdentity ?? {
      requestId: randomUUID(),
      caller,
      readOnly: caller.kind !== "human" && caller.kind !== "pea",
    };
    const url = new URL(request.url);
    // The person's frame says it opened, loaded or was refused: one log line joins it to the
    // publication by Page key, with the surface that drew it. It changes nothing.
    if (url.pathname === peRoutes["page.seen"].path && request.method === "POST") {
      if (caller.kind !== "human") return problem(403, "Only the person's frame reports a Page");
      const seen = peRoutes["page.seen"].body.safeParse(await request.json().catch(() => null));
      // A report that is not canonical is refused by field name alone: its values (a path, perhaps)
      // reach neither the reply nor the log.
      if (!seen.success)
        return problem(
          400,
          `A Page report was refused: ${[...new Set(seen.error.issues.map(({ path }) => path.join(".") || "body"))].join(", ")} is not canonical.`,
        );
      const { code, ...report } = seen.data;
      const known = pageSeenCodes.find((seenCode) => seenCode === code);
      await live.writeDiagnostic?.(
        engineDiagnostics.event("page", {
          ...report,
          ...(code !== undefined && { code: known ?? "other" }),
        }),
      );
      return json({ accepted: true });
    }
    if (url.pathname === peRoutes["page.publish"].path && request.method === "POST") {
      if (caller.kind !== "human" && caller.kind !== "pea")
        return problem(403, "Page publication requires a human or Pea caller");
      const input = peRoutes["page.publish"].body.safeParse(await request.json());
      if (!input.success) return problem(400, input.error.message);
      try {
        if (!publisher) throw Error("Page publication requires a live ActionJournal publisher.");
        const row = await publisher.publish(input.data, effectiveIdentity);
        if (row.state !== "succeeded")
          return json(
            { error: "Page publication did not complete", action: row },
            row.state === "cancelled" ? 409 : 422,
          );
        return json(row.result, 201);
      } catch (error) {
        return problem(422, error instanceof Error ? error.message : String(error));
      }
    }
    const parts = url.pathname.split("/").filter(Boolean); // ["pages", slug?, ...rest]
    const wantsHtml = (request.headers.get("accept") ?? "").includes("text/html");
    if (parts.length === 1)
      return wantsHtml
        ? listPage(await list(requestWait))
        : json({ root: [root].flat(), pages: await list(requestWait) });
    const [, slug = "", ...rest] = parts;
    const library = request.method === "GET" ? pageLibrary(url.pathname, config) : null;
    if (library !== null)
      return new Response(library, {
        headers: {
          "content-type": PAGE_MEDIA[extname(url.pathname)]!,
          "cache-control": "no-cache",
        },
      });
    if (!Agent.pageKeyOf(slug))
      return problem(
        400,
        "a page slug is its folder name (letters, digits, '.', '_', single '-'); a pod's page is <id>--<page>",
      );
    const where = await dirOf(slug, requestWait);
    if (!where) return problem(404, `no page ${slug}: no admitted package contributes it`);
    if (rest.length === 0 && !url.pathname.endsWith("/"))
      return Response.redirect(`${url.origin}${url.pathname}/${url.search}`, 308); // relative links need the slash
    // A Page's load names one Page (ADR 0062 rule 7): it never reaches another Page's routes.
    if (caller.kind === "page" && caller.page !== where.key)
      return refused({
        code: "page.use-page-door",
        door: url.pathname,
        reason: `This request belongs to ${caller.page}, not ${where.key}.`,
      });
    const state = stateOf(where);
    const verb = rest.length === 1 ? rest[0] : undefined;
    if (verb === "state" && request.method === "GET") {
      if (url.searchParams.get("opening") === "1") {
        const response = await live.forward(placesPath, {}, undefined, effectiveIdentity);
        if (!response.ok) return problem(503, "The host can't prepare an open right now.");
        const { hostStart, ticket } = Agent.placesReadingSchema.parse(await response.json());
        return Response.json({ hostStart, ticket }, { headers: { "cache-control": "no-store" } });
      }
      let agent = {};
      let agentError;
      try {
        agent = await pageAgentDeclarations(where.dir);
      } catch (error) {
        agentError = error instanceof Error ? error.message : String(error);
      }
      const rows = await state.rows();
      const cursor = url.searchParams.has("after") ? Number(url.searchParams.get("after")) : null;
      if (cursor !== null && (!Number.isSafeInteger(cursor) || cursor < 0))
        return problem(400, "after is a nonnegative integer event sequence");
      const projection = state.projection();
      return json({
        seq: lastSeq(rows),
        events: cursor === null ? rows.slice(-50) : rows.filter((row) => row.seq > cursor),
        text: projection?.text ?? null,
        textSeq: projection?.seq ?? null,
        agent,
        agentError,
      });
    }
    if (verb === "text" && request.method === "PUT") {
      if (caller.kind === "anonymous")
        return problem(401, "anonymous callers cannot publish Page text");
      if (effectiveIdentity.readOnly)
        return problem(403, "read-only sessions cannot publish Page text");
      if (originOf(caller) === "agent")
        return problem(403, "only a Page or person publishes its text");
      const parsed = peRoutes["page.text"].body.safeParse(await request.json().catch(() => null));
      if (!parsed.success) return problem(400, parsed.error.message);
      if (!(await state.writeText(parsed.data)))
        return problem(409, "text seq is ahead of the log or older than the saved text");
      return new Response(null, { status: 204 });
    }
    if (verb === "events" && request.method === "POST") {
      if (caller.kind === "anonymous")
        return problem(401, "anonymous callers cannot append Page events");
      if (effectiveIdentity.readOnly)
        return problem(403, "read-only sessions cannot append Page events");
      const event: unknown = await request.json().catch((error) => {
        console.error("pages-route: asynchronous operation failed", error);
        return undefined;
      });
      if (typeof event !== "object" || event === null || Array.isArray(event))
        return problem(400, "an event is one JSON object");
      if (originOf(caller) === "agent") {
        let agent;
        try {
          agent = await pageAgentDeclarations(where.dir);
        } catch (error) {
          return problem(422, error instanceof Error ? error.message : String(error));
        }
        const declared = Object.keys(agent);
        const type = Reflect.get(event, "type");
        if (typeof type !== "string" || !Object.hasOwn(agent, type))
          return problem(
            422,
            `undeclared agent event type; declared types: ${declared.join(", ") || "(none)"}`,
          );
      }
      // Two Places of one Page share this log; each row names the document of the Place that wrote it.
      const stamped = documentOf(caller, url.searchParams.get("target"), url.pathname);
      if (stamped instanceof Response) return stamped;
      return json(await state.append(event, originOf(caller), stamped.key ?? null), 201);
    }
    if ((verb === "call" || verb === "act") && request.method === "POST")
      return door(verb, slug, where.key, request, caller, effectiveIdentity);
    if ((verb === "find" || verb === "actions") && request.method === "GET")
      return lookup(verb, slug, where.key, url, caller, request.signal, effectiveIdentity);
    if (verb === "events" && request.method === "GET") {
      const after = Number(
        url.searchParams.get("after") ?? request.headers.get("last-event-id") ?? 0,
      );
      const load = caller.kind === "page" ? caller.load : undefined;
      const scope =
        load && live.subscribeCatalog ? await catalogScope(load.document, caller) : undefined;
      return sse(
        request,
        state,
        Number.isFinite(after) ? after : 0,
        load?.expiresAt,
        load && scope ? (notify) => followCatalog(load.document, scope, caller, notify) : undefined,
      );
    }
    const html = rest.length === 0 || extname(rest.at(-1) ?? "").toLowerCase() === ".html";
    if (request.method !== "GET" && !(request.method === "HEAD" && html))
      return problem(405, `${request.method} has no meaning on a page file`);
    // A browser visit lands on the Page's Place. Only a registered Revit strip loads it directly.
    const fileTarget =
      Agent.documentKeySchema.safeParse(url.searchParams.get("target")).data ?? null;
    if (html && !view && request.headers.get("sec-fetch-dest") === "document")
      return pagePlace(slug, url, fileTarget);
    return file(
      slug,
      where.dir,
      where.key,
      rest.length ? rest : ["index.html"],
      fileTarget,
      caller,
      request,
      view,
      where.kept,
      effectiveIdentity.readOnly,
    );
  }
}

export const pagesRoute = (
  root: (pointer?: string | null) => PagesRoots = productPagesRoots,
  pods: (pointer?: string | null) => PodsRoots = productPodsRoots,
  frontendOrigin: Effect.Effect<string | undefined> = Effect.succeed(undefined),
  views: NativeViews = nativeViews(),
  inProc?: InProcDoor,
) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      const config = Option.getOrElse(yield* Effect.serviceOption(DesktopHostConfig), () =>
        resolveDesktopHostConfig(),
      );
      const fleet = Option.getOrUndefined(yield* Effect.serviceOption(RevitFleet));
      const journal = yield* ActionJournal;
      const diagnostics = yield* FiberSet.make();
      const writeDiagnostic = yield* FiberSet.runtimePromise(diagnostics)();
      const inventoryListeners = new Set<() => void>();
      if (fleet) {
        let lastInventorySignature = "";
        yield* Effect.forkScoped(
          Stream.runForEach(fleet.events, (event) =>
            Effect.sync(() => {
              if (event.type === "session-ended") {
                views.retireSession(event.sessionId);
                for (const notify of inventoryListeners) notify();
                return;
              }
              if (event.type === "roster") {
                const signature = JSON.stringify([
                  event.roster.sessions.map((s) => s.sessionId).sort(),
                  event.roster.documents
                    .map((d) => `${d.sessionId}\0${d.act.key}\0${d.act.fence.openId}`)
                    .sort(),
                ]);
                if (signature !== lastInventorySignature) {
                  lastInventorySignature = signature;
                  for (const notify of inventoryListeners) notify();
                }
              }
            }),
          ).pipe(Effect.ignore),
        );
      }
      const live: PageLive = {
        writeDiagnostic,
        subscribeCatalog: (scope, notify) => pageCatalog?.(notify, scope) ?? (() => {}),
        subscribeInventory:
          fleet &&
          ((notify) => {
            inventoryListeners.add(notify);
            return () => {
              inventoryListeners.delete(notify);
            };
          }),
        sessions: async () => {
          if (!fleet) return [];
          // effect-edge: island, phase 5
          const roster = await Effect.runPromise(fleet.roster);
          return roster.sessions.map((session) => ({
            session: session.sessionId,
            documents: roster.documents
              .filter((doc) => doc.sessionId === session.sessionId)
              .map(
                (doc): LiveDocument => ({
                  openId: doc.act.fence.openId,
                  key: doc.act.key,
                  fence: doc.act.fence,
                  title: doc.title,
                  address: doc.address ?? null,
                  isFamilyDocument: doc.isFamilyDocument ?? false,
                  isActive: doc.isActive,
                }),
              ),
          }));
        },
        // In-process dispatch through `@pe/host-core`'s `InProcDoor` with the request's real
        // `RequestIdentity` (zero loopback HTTP, zero AsyncLocalStorage).
        forward: (path, headers, body, identity) => {
          if (!inProc) return Promise.resolve(problem(503, "this host has no in-process Pe door"));
          const forwardIdentity: RequestIdentityValue = identity ?? {
            requestId: randomUUID(),
            caller: { kind: "anonymous" },
            readOnly: true,
          };
          return inProc.fetch(forwardIdentity)(
            path,
            body === undefined
              ? { headers }
              : {
                  method: "POST",
                  headers: { "content-type": "application/json", ...headers },
                  body: JSON.stringify(body),
                },
          );
        },
      };
      const publisher: PagePublisher | undefined = inProc
        ? {
            publish: async (input, identity) => {
              const id = randomUUID();
              const admitted = await inProc.fetch(identity)("/actions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  id,
                  key: "page.publish",
                  target: { kind: "host" },
                  input,
                }),
              });
              if (!admitted.ok) {
                const detail = await admitted.text().catch(() => "");
                throw Error(detail || `Page publication refused (HTTP ${admitted.status}).`);
              }
              // effect-edge: island, phase 5
              return Effect.runPromise(journal.wait(id));
            },
          }
        : undefined;
      // Page requests wait for content roots without holding up host startup.
      const rootsOwner = acquireContentRoots();
      yield* Effect.addFinalizer(() => Effect.sync(rootsOwner.close));
      const state = config.stateTree();
      const stored = stateScope(state, state.pages);
      const nativeHandler = Effect.gen(function* () {
        const identity = yield* RequestIdentity;
        return yield* HttpEffect.fromWebHandler(async (request) => {
          const caller = identity.caller;
          if (request.method === "GET") {
            const view = views.read(request);
            return view
              ? Response.json(
                  { registrationId: view.id, surface: view.surface, session: view.session },
                  { headers: { "cache-control": "no-store" } },
                )
              : problem(404, "This request does not name a Revit view.");
          }
          if (caller.kind !== "human" || caller.via !== "cli")
            return problem(403, "A Revit view must be registered by the local operator.");
          if (request.method === "DELETE") {
            views.retire(request);
            return json({ ok: true });
          }
          const body = peRoutes["page.native-view.register"].body.safeParse(
            await request.json().catch(() => undefined),
          );
          if (!body.success) return problem(400, body.error.message);
          if (!(await live.sessions()).some((session) => session.session === body.data.session))
            return problem(409, "This Revit session is not connected to the Host.");
          // effect-edge: island, phase 5
          const frontend = await Effect.runPromise(frontendOrigin);
          const hostOrigin = new URL(request.url).origin;
          return Response.json(
            {
              credential: views.register(body.data),
              origins: [hostOrigin, ...(frontend ? [frontend] : [])],
            },
            { headers: { "cache-control": "no-store" } },
          );
        });
      });
      const handler = Effect.gen(function* () {
        const identity = yield* RequestIdentity;
        return yield* HttpEffect.fromWebHandler(async (request) => {
          let podRoots = pods();
          let expired = false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const discoveryWait: DiscoveryWait = {
            done: () => clearTimeout(timer),
            get expired() {
              return expired;
            },
          };
          const timeout = new Promise<Response>((resolve) => {
            if (request.method !== "GET") return;
            timer = setTimeout(() => {
              expired = true;
              const error = new PackageDiscoveryExceeded(podRoots);
              resolve(
                json({ code: error.code, error: error.message, message: error.message }, 503),
              );
            }, packageDiscoveryTimeoutMs);
          });
          const resolvePage = async () => {
            const headerScope = readSessionScope(Object.fromEntries(request.headers));
            // The request's document picks its project home: its own headers, else a Page's load,
            // else the address a Page document request opens.
            const caller = identity.caller;
            const view = fromRevitView(caller, request, views);
            const url = new URL(request.url);
            const named =
              caller.kind === "page"
                ? caller.load?.document
                : view || caller.kind === "human"
                  ? Agent.documentKeySchema.safeParse(url.searchParams.get("target")).data
                  : undefined;
            const scope = {
              ...headerScope,
              documentKey: headerScope.documentKey ?? named ?? undefined,
              bridgeSessionId:
                (caller.kind === "page" ? caller.load?.view?.session : view?.session) ??
                headerScope.bridgeSessionId,
            };
            // effect-edge: island, phase 5
            const { pointer } = fleet ? await Effect.runPromise(targetHomes(fleet, scope)) : {};
            if (root === productPagesRoots || pods === productPodsRoots) {
              await contentRootsReady(pointer);
              if (!contentHomes().some((home) => home.tier === "user")) {
                const error = new ContentHomeUnavailable();
                return json(
                  { code: error.code, error: error.message, message: error.message },
                  error.status,
                );
              }
            }
            if (expired) return timeout;
            const roots = root(pointer);
            podRoots = pods(pointer);
            const pageHandler = createPagesHandler(
              roots,
              podRoots,
              live,
              publisher,
              stored,
              pointer,
              views,
              config,
            );
            const answer = (input: Request) => pageHandler(input, discoveryWait, view, identity);
            return matchPeRoute(request.method, new URL(request.url).pathname)
              ? servePeRoute(request, answer)
              : answer(request);
          };
          try {
            return await Promise.race([resolvePage(), timeout]);
          } finally {
            clearTimeout(timer);
          }
        });
      });
      // One registration claims the bare `/pages` too (a second `add` is refused at boot; see captures).
      const files = requireHostMount("*", "/pages/*", "File");
      yield* router.add(files.method, files.path, handler);
      for (const route of Object.values(httpRoutes)) {
        if (route.owner !== "pages") continue;
        const declared = requirePeMount(route.method, route.path);
        yield* router.add(
          declared.method,
          declared.path,
          declared.path === peRoutes["page.native-view.read"].path ? nativeHandler : handler,
        );
      }
    }),
  );
