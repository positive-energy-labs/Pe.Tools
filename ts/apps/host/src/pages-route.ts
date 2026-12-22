import * as Agent from "@pe/host-contracts/agent";
import { routeManifest } from "@pe/host-contracts/agent/route-manifest";
import { historyHeaders, historyReadOnly } from "@pe/host-core/selection";
import { resolveOperationIntent } from "./capability-act.ts";
import { linkedCatalog } from "@pe/product-catalog/catalog";
import { requireHostMount, requirePeMount } from "./command-registry.ts";
import { servedWebStamp } from "./build-stamp.ts";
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
import { readSessionScope } from "./session-inventory.ts";
/** Scratch Pages and admitted Pod Pages share serving and event state. See pe.js for the author API. */
import {
  HOST_RUNTIME_SERVICE_HEADER,
  HOST_RUNTIME_SERVICE_QUERY,
} from "@pe/host-contracts/contracts";
import { Effect, FiberSet, Option } from "effect";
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
import { parse, type DefaultTreeAdapterMap } from "parse5";
import { z } from "zod";
import {
  DesktopHostConfig,
  resolveDesktopHostConfig,
  type DesktopHostConfigValue,
} from "./desktop-config.ts";
import { lucideSvg } from "./lucide-svg.ts";
import { PAGE_MEDIA } from "./page-artifacts.ts";
import {
  pageDescriptors,
  productPagesRoots,
  scratchPageDirectory,
  type PagesRoots,
} from "./page-libraries.ts";
import { PAGE_LIBRARY_SOURCES } from "./page-library-sources.ts";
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
        build: config.lane === "installed" ? servedWebStamp?.build : undefined,
        operations: Object.fromEntries(
          [...linkedCatalog().entries.keys()].flatMap((key) => {
            const intent = resolveOperationIntent(key);
            return intent ? [[key, intent.needs]] : [];
          }),
        ),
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

type PageCatalogScope = { documentKey?: Agent.DocumentKey; bridgeSessionId?: string };
/** The catalog's own change publications for one document scope (the store behind `capabilities.find`). */
type CatalogObserver = (notify: () => void, scope: PageCatalogScope) => () => void;
let pageCatalog: CatalogObserver | undefined;
/** Bound at boot by the service that owns the catalog store, as `bindControl` binds its sources. */
export const bindPageCatalog = (observe: CatalogObserver) => {
  pageCatalog = observe;
};
type PageLive = {
  writeDiagnostic?(entry: Effect.Effect<void>): Promise<void>;
};
/** Host-side publisher backing `POST /pe/pages/publish`. */
export interface PagePublisher {
  readonly publish: (
    input: unknown,
    identity: RequestIdentityValue,
  ) => Promise<Agent.ActionReceipt>;
}
/** Only an admitted caller can attribute an event to a Page. */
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
      "content-security-policy": "frame-ancestors 'self'",
    },
  });

function pageScope(request: Request) {
  const params = new URL(request.url).searchParams;
  const headers = readSessionScope(Object.fromEntries(request.headers));
  const target = params.get("target");
  const session = params.get("session");
  if (
    params.getAll("session").length > 1 ||
    params.getAll("target").length > 1 ||
    (target !== null && headers.documentKey && target !== headers.documentKey) ||
    (session !== null &&
      (!session.trim() || (headers.bridgeSessionId && session !== headers.bridgeSessionId)))
  )
    throw Error("Expected one document key and session");
  return {
    ...headers,
    documentKey: Agent.documentKeySchema.optional().parse(target ?? headers.documentKey),
    bridgeSessionId: session ?? headers.bridgeSessionId,
  };
}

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
  live: PageLive = {},
  publisher?: PagePublisher,
  /** Where Page state lives: one folder per slug under the machine state root, never in a home. */
  storedInput?: StateDirectory,
  /** The project home of the document the request works on: its project Pods are admitted too. */
  projectPointer?: string | null,
  config?: DesktopHostConfigValue,
) {
  const stored: StateDirectory =
    storedInput ??
    (() => {
      const state = (config ?? resolveDesktopHostConfig()).stateTree();
      return stateScope(state, state.pages);
    })();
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
   * so no key names a home. A scratch Page must match its folder's exact spelling.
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
  const opening = await pe.documentAct();
  await pe.do("revit.context.show-elements", { elementIds: [1234] }, opening);   // pe.find, pe.read, pe.do: Pea's doors
  await pe.script("./checks/census.csx", { expectedDocument: opening });                      // C# beside the page; pe.picture, pe.diff, pe.reading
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
    request: Request,
    kept?: { prefix: string; members: readonly PackageMember[] },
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
      return pageFileBytes(
        request.method === "HEAD" ? null : withPageKey(raw.toString("utf8"), page),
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
        stop = () => {
          last = Infinity;
          request.signal.removeEventListener("abort", stop);
          clearInterval(beat);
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

  return (
    request: Request,
    requestWait?: DiscoveryWait,
    identity?: RequestIdentityValue,
    scope?: ReturnType<typeof pageScope>,
  ) =>
    handle(request, requestWait, identity, scope).catch((error: unknown) => {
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
   * A browser navigation opens a Page Place (ADR 0062). A Revit strip loads the Page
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
    requestIdentity?: RequestIdentityValue,
    scope?: ReturnType<typeof pageScope>,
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
    if (
      request.method !== "GET" &&
      request.method !== "HEAD" &&
      historyHeaders(request.headers).point
    ) {
      const refusal = historyReadOnly();
      return problem(refusal.status, refusal.message);
    }
    if (url.pathname === peRoutes["page.publish"].path && request.method === "POST") {
      if (effectiveIdentity.readOnly) return problem(403, "Page publication requires a writer");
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
    try {
      scope ??= pageScope(request);
    } catch {
      return problem(400, "Expected one document key and session");
    }
    const state = stateOf(where);
    const verb = rest.length === 1 ? rest[0] : undefined;
    if (verb === "state" && request.method === "GET") {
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
      return json(await state.append(event, originOf(caller), scope.documentKey ?? null), 201);
    }
    if (verb === "events" && request.method === "GET") {
      const after = Number(
        url.searchParams.get("after") ?? request.headers.get("last-event-id") ?? 0,
      );
      return sse(
        request,
        state,
        Number.isFinite(after) ? after : 0,
        (notify) => pageCatalog?.(notify, scope) ?? (() => {}),
      );
    }
    const html = rest.length === 0 || extname(rest.at(-1) ?? "").toLowerCase() === ".html";
    if (request.method !== "GET" && !(request.method === "HEAD" && html))
      return problem(405, `${request.method} has no meaning on a page file`);
    if (
      html &&
      request.headers.get("sec-fetch-dest") === "document" &&
      !(url.searchParams.get("surface") === "revit-strip" && scope.bridgeSessionId)
    )
      return pagePlace(slug, url, scope.documentKey ?? null);
    return file(
      slug,
      where.dir,
      where.key,
      rest.length ? rest : ["index.html"],
      request,
      where.kept,
    );
  }
}

export const pagesRoute = (
  root: (pointer?: string | null) => PagesRoots = productPagesRoots,
  pods: (pointer?: string | null) => PodsRoots = productPodsRoots,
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
      const live = { writeDiagnostic };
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
            let scope;
            try {
              scope = pageScope(request);
            } catch {
              return problem(400, "Expected one document key and session");
            }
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
              config,
            );
            const answer = (input: Request) => pageHandler(input, discoveryWait, identity, scope);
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
        yield* router.add(declared.method, declared.path, handler);
      }
    }),
  );
