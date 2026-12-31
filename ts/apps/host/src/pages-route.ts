import * as Agent from "@pe/host-contracts/agent";
import { routeManifest } from "@pe/host-contracts/agent/route-manifest";
import { historyHeaders, historyReadOnly } from "@pe/host-core/selection";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { tsOnlyOperationCatalog } from "@pe/product-catalog/operations";
import { commands } from "@pe/product-catalog/actions";
import { requireHostMount, requirePeMount } from "./command-registry.ts";
import { servedWebStamp } from "./build-stamp.ts";
import { logPage, pageSeenCodes } from "./page-publication.ts";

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

import {
  ActionJournal,
  RequestIdentity,
  RevitFleet,
  type InProcDoor,
  type RequestIdentityValue,
} from "@pe/host-core";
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
import { PAGE_CAPTURE_HEADER, PAGE_CAPTURE_TOKEN } from "./evidence/page-look.ts";
import { escapeHtml, withPageKey } from "./page-publication.ts";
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

type PageLibraryConfig = Pick<
  DesktopHostConfigValue,
  "lane" | "executablePath" | "sourceRoot" | "serviceName"
>;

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

const RUNTIME_SLOT = '"__PE_RUNTIME_SLOT__"';
const CLIENT_SLOT = '"__PE_CLIENT_SLOT__"';
const GLYPHS_SLOT = '"__PE_GLYPHS_SLOT__"';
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
  for (const slot of [RUNTIME_SLOT, CLIENT_SLOT, GLYPHS_SLOT])
    if (!source.includes(slot)) throw Error(`pe.js must hold one \`${slot}\` slot`);
  const rendered = source
    .replace(CLIENT_SLOT, () => peClientScript())
    .replace(GLYPHS_SLOT, () => (glyphProjection ??= pageGlyphs()))
    .replace(RUNTIME_SLOT, () =>
      JSON.stringify({
        header: HOST_RUNTIME_SERVICE_HEADER,
        query: HOST_RUNTIME_SERVICE_QUERY,
        service: config.serviceName,
        build: config.lane === "installed" ? servedWebStamp?.build : undefined,
        operations: Object.fromEntries(
          [...hostOpCatalog, ...tsOnlyOperationCatalog]
            .filter((row) => !row.internal || row.effect === "Read")
            .map((row) => [row.key, row.needs]),
        ),
        commands: Object.fromEntries(
          Object.entries(commands).map(([key, row]) => [
            key,
            "takesDocument" in row && row.takesDocument ? "optional-document" : row.needs,
          ]),
        ),
        reads: [...hostOpCatalog, ...tsOnlyOperationCatalog]
          .filter((row) => row.effect === "Read" || row.effect === "TransactRead")
          .map((row) => row.key),
      }),
    );
  const unfilled = rendered.match(/"__PE_[A-Z_]+_SLOT__"/);
  if (unfilled) throw Error(`Unfilled pe.js slot: ${unfilled[0]}`);
  return rendered;
};

export const pageLibrary = (path: string, config?: PageLibraryConfig): string | null => {
  if (path === "/pages/pe.js") return servedPe(config);
  if (path === "/pages/pe.css")
    return `${asset("ui/pe-ui.css", config)}\n${asset("pe.css", config)}`;
  if (path === "/pages/revit.js") {
    const host = config ?? resolveDesktopHostConfig();
    const source = asset("revit.js", host);
    return host.lane === "installed" ? source : classicRevit(source);
  }
  const file = path.slice("/pages/".length);
  return Object.hasOwn(PAGE_LIBRARY_SOURCES, file) ? asset(file, config) : null;
};

const SEGMENT = /^[a-z0-9_-][a-z0-9_.-]*$/i;
const HEARTBEAT_MS = 15_000;
const isMissing = (error: unknown) => (error as { code?: string } | null)?.code === "ENOENT";

export type PageRow = {
  slug: string;
  key: string | null;
  title: string;
  url: string | null;
  modifiedAt: string | null;
  pod: string | null;
};
type Signal = (path: string) => void;

type PageCatalogScope = { documentKey?: Agent.DocumentKey; bridgeSessionId?: string };
type CatalogObserver = (notify: () => void, scope: PageCatalogScope) => () => void;
let pageCatalog: CatalogObserver | undefined;
export const bindPageCatalog = (observe: CatalogObserver) => {
  pageCatalog = observe;
};
type LiveObserver = (say: (event: "work" | "reading", data: unknown) => void) => () => void;
let pageLive: LiveObserver | undefined;
export const bindPageLive = (observe: LiveObserver) => void (pageLive = observe);
type PageLive = {
  writeDiagnostic?(entry: Effect.Effect<void>): Promise<void>;
};
export interface PagePublisher {
  readonly publish: (
    input: unknown,
    identity: RequestIdentityValue,
  ) => Promise<Agent.ActionReceipt>;
}
export class PageFolder {
  private readonly signals = new Set<Signal>();
  private pageDir: string;
  private unwatch: (() => void) | null = null;
  constructor(pageDir: string) {
    this.pageDir = resolve(pageDir);
  }
  rebind(pageDir: string) {
    const next = resolve(pageDir);
    if (this.pageDir === next && (this.unwatch !== null || this.signals.size === 0)) return;
    this.pageDir = next;
    const previous = this.unwatch;
    this.unwatch = null;
    previous?.();
    if (this.signals.size) this.unwatch = this.watch();
  }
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
        clearTimeout(pending.get(path));
        pending.set(
          path,
          setTimeout(() => {
            pending.delete(path);
            for (const signal of this.signals) signal(path);
          }, 50),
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

export function createPagesHandler(
  root: PagesRoots,
  pods?: PodsRoots,
  live: PageLive = {},
  publisher?: PagePublisher,
  folders = new Map<string, PageFolder>(),
  projectPointer?: string | null,
  config?: DesktopHostConfigValue,
) {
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
  const dirOf = async (slug: string, requestWait?: DiscoveryWait) => {
    const [id, page, ...more] = slug.split("--");
    if (page === undefined) {
      requestWait?.done();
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
          kept: pod.rereadFailure ? { prefix: row.path, members: pod.members } : undefined,
        };
    }
    return null;
  };
  const folderOf = (where: { dir: string; slug: string; exists: boolean }) => {
    let folder = folders.get(where.slug);
    if (!folder) folders.set(where.slug, (folder = new PageFolder(where.dir)));
    else if (where.exists) folder.rebind(where.dir);
    return folder;
  };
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
<p>A page is a folder with an <code>index.html</code>; a pod carries pages in its <code>pages/</code> folder. These lines give it Revit:</p>
<pre>&lt;link rel="stylesheet" href="/pages/pe.css"&gt;
&lt;script src="/pages/pe.js"&gt;&lt;/script&gt;
&lt;script&gt;
  const opening = await pe.documentAct();
  await pe.do("revit.context.show-elements", { elementIds: [1234] }, opening);   // pe.find, pe.read, pe.do: Pea's doors
  await pe.script("./checks/census.csx", { expectedDocument: opening });                      // C# beside the page; pe.picture, pe.diff, pe.reading
&lt;/script&gt;</pre>
<p>A Page stores nothing by itself. A Page in a pod keeps the values its <code>pod.json</code> declares through <code>pe.cells</code>. See the Pages skill for the full <a href="/pages/pe.js">pe.js</a> reference.</p>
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

  function sse(request: Request, folder: PageFolder, catalog?: (notify: () => void) => () => void) {
    const encoder = new TextEncoder();
    let stop = () => {};
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(": open\n\n"));
        const say = (event: string, data: unknown = {}) =>
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        const unhear = folder.hear((path) => say("file", { path }));
        const uncatalog = catalog?.(() => say("catalog")) ?? (() => {});
        const unlive = pageLive?.(say) ?? (() => {});
        const beat = setInterval(() => say("ping"), HEARTBEAT_MS);
        stop = () => {
          request.signal.removeEventListener("abort", stop);
          clearInterval(beat);
          unhear();
          uncatalog();
          unlive();
          try {
            controller.close();
          } catch (error) {
            console.warn("ts/apps/host/src/pages-route.ts: fallback after failure", error);
          }
        };
        request.signal.addEventListener("abort", stop);
        if (request.signal.aborted) stop();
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
      return json({ error: error.message, message: error.message, code: error.code }, 503);
    });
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
    if (url.pathname === peRoutes["page.seen"].path && request.method === "POST") {
      if (caller.kind !== "human") return problem(403, "Only the person's frame reports a Page");
      const seen = peRoutes["page.seen"].body.safeParse(await request.json().catch(() => null));
      if (!seen.success)
        return problem(
          400,
          `A Page report was refused: ${[...new Set(seen.error.issues.map(({ path }) => path.join(".") || "body"))].join(", ")} is not canonical.`,
        );
      const { code, ...report } = seen.data;
      const known = pageSeenCodes.find((seenCode) => seenCode === code);
      await live.writeDiagnostic?.(
        logPage({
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
    const parts = url.pathname.split("/").filter(Boolean);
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
      return Response.redirect(`${url.origin}${url.pathname}/${url.search}`, 308);
    try {
      scope ??= pageScope(request);
    } catch {
      return problem(400, "Expected one document key and session");
    }
    const folder = folderOf(where);
    if (rest.length === 1 && rest[0] === "events" && request.method === "GET")
      return sse(request, folder, (notify) => pageCatalog?.(notify, scope) ?? (() => {}));
    const html = rest.length === 0 || extname(rest.at(-1) ?? "").toLowerCase() === ".html";
    if (request.method !== "GET" && !(request.method === "HEAD" && html))
      return problem(405, `${request.method} has no meaning on a page file`);
    if (
      html &&
      request.headers.get("sec-fetch-dest") === "document" &&
      request.headers.get(PAGE_CAPTURE_HEADER) !== PAGE_CAPTURE_TOKEN &&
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
      const rootsOwner = acquireContentRoots();
      yield* Effect.addFinalizer(() => Effect.sync(rootsOwner.close));
      const folders = new Map<string, PageFolder>();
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
              folders,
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
      const files = requireHostMount("*", "/pages/*", "File");
      yield* router.add(files.method, files.path, handler);
      for (const route of Object.values(httpRoutes)) {
        if (route.owner !== "pages") continue;
        const declared = requirePeMount(route.method, route.path);
        yield* router.add(declared.method, declared.path, handler);
      }
    }),
  );
