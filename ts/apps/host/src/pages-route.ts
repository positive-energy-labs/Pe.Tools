import { peMountKind, requireHostMount, requirePeMount } from "./command-registry.ts";
import { stateScope } from "@pe/host-contracts/service-identity";
import {
  acquireContentRoots,
  contentRootsReady,
  contentHomes,
  ContentHomeUnavailable,
} from "./content-roots.ts";
import { HOST_RPC_DOCUMENT_FENCE_HEADER, runSdkBoundary, readSessionScope } from "./sdk-session.ts";
import { targetHomeDocument } from "@pe/host-internal/target-homes";
import { httpRoutes, peRouteUrl } from "@pe/agent-contracts/pe-api";
import { servePeRoute, peClientScript, matchPeRoute } from "@pe/mcps/product-catalog";
import { peRoutes } from "@pe/mcps/product-catalog";
/** Scratch Pages and admitted Pod Pages share serving, binding and event state. See pe.js for the author API. */
import { readFileSync, watch } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { wrongPodModel } from "./pod-model.ts";
import { Context, Effect, Layer, Option } from "effect";
import { HttpEffect, HttpRouter, HttpServer } from "effect/http";
import {
  HOST_CONTEXT_HEADER,
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
  HOST_RPC_ORIGIN_HEADER,
  HOST_RUNTIME_SERVICE_HEADER,
  HOST_RUNTIME_SERVICE_QUERY,
} from "@pe/host-contracts/contracts";
import {
  routeAddress,
  oneName,
  addressSchema,
  pageBindingSchema,
  parseContributionKey,
  capabilityActRequestSchema,
  defaultCapabilityIcon,
  DO_CAPABILITY_KINDS,
  doCapabilityKindOf,
  locateInventoryDocument,
  pageKeyOf,
  ROUTE_DIRECTORY,
  pageChoiceSchema,
  resolveCallTarget,
  unboundPage,
  readingKey,
  nameOf,
  type Caller,
  type DocumentActTarget,
  sameOpenFence,
  documentActTargetSchema,
  type OpenFence,
  documentKeySchema,
  type PageBinding,
  type PageChoice,
  type PageTargetReading,
  type PageWrite,
  type Refusal,
  type TargetInventory,
  type TargetResolution,
} from "@pe/agent-contracts";
import { z } from "zod";
import { lucideSvg } from "@pe/kit/lucide-svg";
import { parse, type DefaultTreeAdapterMap } from "parse5";
import { resourceSnapshot, type DemandValue, type ResourceObserver } from "@pe/runtime";
import { RevitBridge } from "@pe/host-internal/bridge";
import { hostOwnership, hostState } from "./host-ownership.ts";
import {
  admitPage,
  bindControl,
  currentCaller,
  mintPageDoor,
  pageActDoor,
  refusalHeaders,
  documentAcquisition,
  emitPagePinRevoke,
} from "./control.ts";
import { Refused } from "@pe/host-internal/refused";
import {
  listPackages,
  productPodsRoots,
  type AdmittedPackage,
  type PodsRoots,
} from "./packages.ts";
import {
  PackageDiscoveryExceeded,
  packageDiscoveryTimeoutMs,
  requirePackageAvailable,
} from "./pod-capture.ts";
import { activePackages, projectPodIds } from "./package-lifecycle.ts";
import {
  pageDescriptors,
  productPagesRoots,
  scratchPageDirectory,
  type PagesRoots,
} from "./page-libraries.ts";
import { PAGE_LIBRARY_SOURCES } from "./page-library-sources.ts";
import { exportPage } from "./page-export.ts";
import { escapeHtml, withPageKey } from "./page-publication.ts";
import type { ActionJournal } from "./action-journal.ts";
import { ActionJournalService } from "./receipt-services.ts";
import { PAGE_MEDIA } from "./page-artifacts.ts";
import {
  appendLine,
  read as readStoredFile,
  readLines,
  writeState,
  stateKind,
  stateLog,
  type StateDirectory,
} from "@pe/host-contracts/kinds";
import { stateDirectory } from "@pe/host-contracts/service-identity";
import {
  nativeViewClaim,
  nativeViewHeader,
  nativeViewProofs,
  nativeViewQuery,
  type NativePageView,
} from "./page-native-view.ts";
import { readRibbonTier } from "./ribbon-settings.ts";

/**
 * Each library file beside its source on the dev lane, so an edit is live on the next request;
 * staged under `<exeDir>/pages` when installed (`scripts/stage-web.ts`).
 */
const assetPath = (name: string) => {
  const source = Object.entries(PAGE_LIBRARY_SOURCES).find(([file]) => file === name)?.[1];
  if (!source) throw Error(`Unknown Page library ${name}`);
  return hostOwnership.lane === "installed"
    ? join(dirname(process.execPath), "pages", name)
    : fileURLToPath(new URL(source, import.meta.url));
};

/**
 * The facsimile is an ES module for the web app; pages load classic scripts (their inline handlers
 * need globals), so its one closing `export { … }` line becomes `globalThis.rv = { … }` and the
 * whole file runs inside one function scope.
 */
const classicRevit = () => {
  const source = asset("revit.js");
  const exports = /^export \{([^}]*)\};?\s*$/m;
  if (!exports.test(source)) throw Error("revit.js must end with one `export { … }` line");
  // One function scope, so the module's helpers (esc, set, …) never collide with a page's globals.
  return `(() => {
${source.replace(exports, "globalThis.rv = {$1};")}
})();
`;
};
const asset = (name: string) => {
  try {
    return readFileSync(assetPath(name), "utf8");
  } catch (error) {
    if (isMissing(error)) throw Error(`Page library ${name} is missing; build @pe/kit first`);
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
    DO_CAPABILITY_KINDS.map((kind) => {
      const icon = defaultCapabilityIcon(kind);
      return [kind, "glyph" in icon ? icon.glyph : ""];
    }),
  );
  const names = new Set([
    ...Object.values(fallback),
    ...ROUTE_DIRECTORY.map((route) => route.iconKey),
  ]);
  return JSON.stringify({
    fallback,
    assets: Object.fromEntries([...names].map((name) => [name, lucideSvg(name, 16)])),
  });
};
const servedPe = () => {
  const source = asset("pe.js");
  if (!source.includes(RUNTIME_SLOT)) throw Error(`pe.js must hold one \`${RUNTIME_SLOT}\` slot`);
  const rendered = source
    .replace("/*pe:client*/ null", peClientScript())
    .replace("/*pe:glyphs*/ null", () => (glyphProjection ??= pageGlyphs()))
    .replace(
      RUNTIME_SLOT,
      JSON.stringify({
        header: HOST_RUNTIME_SERVICE_HEADER,
        query: HOST_RUNTIME_SERVICE_QUERY,
        service: hostOwnership.serviceName,
        nativeViewHeader,
        nativeViewQuery,
      }),
    );
  const unfilled = rendered.match(/\/\*pe:[^*]+\*\/\s*null\b/);
  if (unfilled) throw Error(`Unfilled pe.js slot: ${unfilled[0]}`);
  return rendered;
};

/** A host library by URL, or null: serving, export and publication preview read the same bytes. */
export const pageLibrary = (path: string): string | null => {
  if (path === "/pages/pe.js") return servedPe();
  if (path === "/pages/pe.css") return `${asset("base.css")}\n${asset("pe.css")}`;
  if (path === "/pages/revit.js") return classicRevit();
  const file = path.slice("/pages/".length);
  return Object.hasOwn(PAGE_LIBRARY_SOURCES, file) ? asset(file) : null;
};

/** One file segment: a leading dot is refused, so editor droppings stay private. */
const SEGMENT = /^[a-z0-9_-][a-z0-9_.-]*$/i;
const HEARTBEAT_MS = 15_000;
/** Waits after a discovery expiry before the page-target Reading asks again; then every 10 s. pe.js keeps the same pace. */
const discoveryRetryMs = [1_000, 2_000, 5_000];
function followPageTarget(
  locate: () => Promise<{
    read: () => Promise<PageTargetReading>;
    subscribe: (send: () => void) => (() => void)[];
  }>,
  publish: (result: DemandValue<PageTargetReading>) => void,
) {
  let closed = false;
  let turn = 0;
  let stops: (() => void)[] = [];
  let retry: ReturnType<typeof setTimeout> | undefined;
  const fail = (error: unknown, again: () => void, tries: number) => {
    if (closed) return;
    publish({ error: error instanceof Error ? error.message : String(error) });
    if (error instanceof PackageDiscoveryExceeded)
      retry = setTimeout(again, discoveryRetryMs[tries] ?? 10_000);
  };
  const start = async () => {
    const { read, subscribe } = await locate();
    if (closed) return;
    const send = (tries = 0) => {
      const mine = ++turn;
      clearTimeout(retry);
      void read().then(
        (value) => {
          if (!closed && mine === turn) publish({ value });
        },
        (error: unknown) => {
          if (mine === turn) fail(error, () => send(tries + 1), tries);
        },
      );
    };
    stops = subscribe(send);
    send();
  };
  const boot = (tries = 0) =>
    void start().catch((error: unknown) => fail(error, () => boot(tries + 1), tries));
  boot();
  return () => {
    closed = true;
    clearTimeout(retry);
    for (const stop of stops) stop();
  };
}
const isMissing = (error: unknown) => (error as { code?: string } | null)?.code === "ENOENT";

const pageEventRowSchema = z.object({
  seq: z.number(),
  at: z.string(),
  origin: z.string(),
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
/** A named push on a page's stream that is not a log row: `binding`, `file`. */
type Signal = (event: "binding" | "file", data: unknown) => void;

/** One open document as the bridge lists it. */
type LiveDocument = {
  openId: string;
  key?: string | null;
  fence?: OpenFence | null;
  title: string;
  address?: string | null;
  isFamilyDocument: boolean;
  isActive: boolean;
  projectHome?: string | null;
};
type PageContentScope = {
  opening: DocumentActTarget;
  session: string;
  pointer: string | null;
};
type NativeRequest = { view: NativePageView; proof?: string };
type TargetContent = PageContentScope | NativePageView;
/** A connected Revit; `documents` is null while its state has not arrived. */
export type LiveSession = { session: string; documents: readonly LiveDocument[] | null };
/** What the page doors need from the running host; tests hand in their own. */
export type PageLive = {
  sessions(): Promise<readonly LiveSession[]>;
  subscribeInventory?(notify: () => void): () => void;
  /** Forward a Page read or a Do request with the minted Page context. */
  forward(
    path: "/call" | typeof capabilityActPath,
    headers: Record<string, string>,
    body: unknown,
  ): Promise<Response>;
};
const noLive: PageLive = {
  sessions: async () => [],
  forward: async () => problem(503, "this host has no Revit composition"),
};

/** A person's pin consents to one exact open lifetime of its key: a reopen is another lifetime. */
const samePin = (held: DocumentActTarget | undefined, current: DocumentActTarget | null) =>
  !!held && !!current && held.key === current.key && sameOpenFence(held.fence, current.fence);
/** The exact lifetime a slot resolved to. A resolution that names no fence names no lifetime. */
const lifetimeOf = (resolution: TargetResolution | null): DocumentActTarget | null =>
  resolution?.kind === "resolved" &&
  resolution.target.kind === "document" &&
  "fence" in resolution.target
    ? { key: resolution.target.key, fence: resolution.target.fence }
    : null;

function resolveContent(scope: TargetContent, sessions: readonly LiveSession[]): TargetResolution {
  const session = sessions.find((live) => live.session === scope.session);
  if (!session) return { kind: "choose", reason: "session-gone" };
  if (!scope.opening) return { kind: "choose", reason: "missing" };
  const documents = session.documents?.filter((doc) => (doc.projectHome ?? null) === scope.pointer);
  return resolveSlot(
    { kind: "pinned", key: scope.opening.key },
    [{ ...session, documents: documents ?? null }],
    scope.opening,
  );
}

function permissionSlot(slot: PageChoice, view?: NativePageView): PageChoice {
  return view && (slot.kind !== "pinned" || slot.key !== view.opening?.key)
    ? { kind: "none" }
    : slot;
}

const callBodySchema = peRoutes["page.call"].body;
const actBodySchema = peRoutes["page.act"].body;
const capabilityActPath = httpRoutes["capabilities.act"].path;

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
              address: addressSchema.safeParse(doc.address).data ?? null,
              key: documentKeySchema.safeParse(doc.key).data ?? null,
              fence: doc.fence ?? null,
              kind: doc.isFamilyDocument ? ("family" as const) : ("project" as const),
            })),
          },
    ]),
  ),
});

/**
 * A slot against the live sessions. `none` names nothing: it is `choose`, with one Revit or two,
 * never the active document (K15, ADR 0017 D10).
 */
function resolveSlot(
  slot: PageChoice,
  sessions: readonly LiveSession[],
  act?: DocumentActTarget,
): TargetResolution {
  const inventory = inventoryOf(
    act
      ? sessions.map((session) => ({
          ...session,
          documents:
            session.documents?.filter(
              (doc) => doc.key !== act.key || (!!doc.fence && sameOpenFence(doc.fence, act.fence)),
            ) ?? null,
        }))
      : sessions,
  );
  if (slot.kind === "pinned") {
    const resolved = resolveCallTarget(
      { needs: "document", target: { kind: "document", key: slot.key } },
      inventory,
    );
    if (resolved.kind === "resolved" && resolved.target.kind === "document") {
      const match = locateInventoryDocument(slot.key, inventory);
      if (match) return { ...resolved, target: { ...resolved.target, session: match.session } };
    }
    return resolved;
  }
  return { kind: "choose", reason: "missing" };
}

/** The host-stamped origin of a row; never a header. */
const originOf = (caller: Caller) =>
  caller.kind === "page" ? "page" : caller.kind === "human" ? "person" : "agent";

const unboundRefusal = (door: string): Refusal => ({
  code: "page.unbound",
  door,
  reason: `Refused at ${door}: this Page has no target. Pin a document from the chip.`,
});

/**
 * One Page's log, text projection and binding. They are machine state (ADR 0037 rule 6): `dir` is the
 * Page's folder under the state root, never the Page's own folder in a home. Appends are serial
 * per page. Page state is discard class (ADR 0039): a text projection or binding that does not decode is
 * deleted with one notice and reads as absent. The event log is append-only and decodes per line:
 * a bad line is left out with one notice, and a read never rewrites the file.
 */
const pageFileKind = <T>(schema: z.ZodType<T>, name: "binding.json" | "text.json", slug: string) =>
  stateKind({
    schema,
    place: () => `Page ${slug}`,
    segments: () => [name],
  });
const pageEventsKind = stateLog({
  schema: pageEventRowSchema,
  place: (slug: string) => `Page ${slug}`,
  segments: (_slug: string) => ["events.jsonl"],
});
export class PageState {
  private readonly listeners = new Set<Listener>();
  private readonly signals = new Set<Signal>();
  private unwatch: (() => void) | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly pageDir: string,
    private readonly storage: StateDirectory,
  ) {}
  private get dir() {
    return this.storage.path;
  }
  private stored<T>(file: "text.json" | "binding.json", schema: z.ZodType<T>, missing: T) {
    const read = readStoredFile(pageFileKind(schema, file, basename(this.dir)).in(this.storage));
    return read.kind === "ok" ? read.value : missing;
  }
  async rows(): Promise<PageEventRow[]> {
    const read = readLines(pageEventsKind.in(this.storage, basename(this.dir)));
    return read.kind === "ok" ? read.values : [];
  }
  append(event: unknown, origin: string): Promise<PageEventRow> {
    const job = this.queue.then(async () => {
      // After the last row that reads, not a count: a line left out must not hand its number out twice.
      const seq = lastSeq(await this.rows()) + 1;
      const row: PageEventRow = { seq, at: new Date().toISOString(), origin, event };
      appendLine(pageEventsKind.in(this.storage, basename(this.dir)), row);
      for (const listen of this.listeners) listen(row);
      return row;
    });
    this.queue = job.catch((error) => {
      console.error("pages-route: asynchronous operation failed", error);
      return undefined;
    });
    return job;
  }
  /** A binding names a document as data in the file, never in its path. */
  binding(): PageBinding {
    return this.stored("binding.json", pageBindingSchema, unboundPage);
  }
  writeBinding(value: PageBinding) {
    writeState(
      pageFileKind(pageBindingSchema, "binding.json", basename(this.dir)).in(this.storage),
      JSON.stringify(value, null, 2),
    );
    this.signal("binding", {});
  }
  projection() {
    return this.stored("text.json", peRoutes["page.text"].body.nullable(), null);
  }
  /** Authored content, never machine state: imports and unopened Pages declare the same events. */
  async agent() {
    const file = join(this.pageDir, "index.html");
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
  async writeText(value: z.infer<(typeof peRoutes)["page.text"]["body"]>) {
    const seq = lastSeq(await this.rows());
    if (value.seq > seq || value.seq < (this.projection()?.seq ?? 0)) return false;
    writeState(
      pageFileKind(peRoutes["page.text"].body, "text.json", basename(this.dir)).in(this.storage),
      JSON.stringify(value),
    );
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
      if (isMissing(error)) return () => {};
      throw error;
    }
  }
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const problem = (status: number, message: string) => json({ error: message, message }, status);
/** A door refusal, the shape `/actions` answers: 403, named, never dispatched. */
const refused = (refusal: Refusal) =>
  Response.json(
    { error: refusal.reason, message: refusal.reason, refusal, notDispatched: true },
    { status: 403, headers: refusalHeaders(refusal.code) },
  );
/** A slot that names no one document (or not yet): 409 with the resolver's own words. */
const unresolved = (
  door: string,
  resolution: Exclude<TargetResolution, { kind: "resolved" }>,
  guidance = "Bind it from the chip.",
) => {
  const why =
    resolution.kind === "choose"
      ? `choose: ${resolution.reason}`
      : resolution.kind === "failed"
        ? `failed: ${resolution.message}`
        : "checking";
  const message = `Refused at ${door}: the Page names no document (${why}). ${guidance}`;
  return json({ error: message, message, resolution, notDispatched: true }, 409);
};

/** A catalog row's `op:<key>` (what `pe.find` answers) names the operation `<key>`. */
const bareOp = (key: string) => key.replace(/^op:/, "");
type DiscoveryWait = { done(): void; readonly expired: boolean };

/**
 * The pages handler over the Pages root and the Pods root: a plain web handler, so tests need no
 * server and SSE is a ReadableStream. No pods root means no pod pages.
 */
export function createPagesHandler(
  root: PagesRoots,
  pods?: PodsRoots,
  live: PageLive = noLive,
  journal?: ActionJournal,
  /** Where Page state lives: one folder per slug under the machine state root, never in a home. */
  stored: StateDirectory = stateScope(hostState(), hostState().pages),
  projectPointer?: string | null,
) {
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
      for (const pod of listing.packages) if (pod.id === id) requirePackageAvailable(pod);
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
      return found && { ...found, pod: null, state: join(stored.path, basename(found.dir)) };
    }
    if (more.length || !pods) return null;
    for (const pod of await pagePackages(id, requestWait)) {
      const row = pod.contributions.find(
        (one) => one.kind === "page" && one.path === `pages/${page}`,
      );
      if (pod.id === id && row)
        return {
          dir: join(pod.directory, row.path),
          pod: pod.id,
          key: row.key,
          state: join(stored.path, slug),
        };
    }
    return null;
  };
  const states = new Map<string, PageState>();
  /** By folder: a renamed pod's page keeps its slug and opens its state where it lives now. */
  const stateOf = (where: { dir: string; state: string }) => {
    let state = states.get(where.dir);
    if (!state) {
      states.set(
        where.dir,
        (state = new PageState(where.dir, stateDirectory(stored, basename(where.state)))),
      );
    }
    return state;
  };
  bindControl({
    pagePin: async (page) => {
      const slug = pageActDoor(page).split("/")[2];
      if (!slug) return null;
      const sessions = await live.sessions();
      // Consent belongs to machine Page state, independent of the current content home.
      const binding = new PageState("", stateDirectory(stored, slug)).binding();
      if (binding.boundBy.default !== "human" || binding.slots.default.kind !== "pinned")
        return null;
      const pin = binding.pinLifetimes.default;
      const lifetime = lifetimeOf(resolveSlot(binding.slots.default, sessions, pin));
      return samePin(pin, lifetime) ? lifetime : null;
    },
  });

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
    native?: Parameters<typeof withPageKey>[2],
  ) {
    if (!segments.every((s) => SEGMENT.test(s)))
      return problem(400, "that is not a page file path");
    const path = join(dir, ...segments);
    try {
      // The segment check is lexical; a junction or symlink inside the Page could still lead anywhere on the
      // machine, so the resolved file must stay under the resolved Page folder (as page-export.ts does).
      const actual = await realpath(path);
      const within = relative(await realpath(dir), actual);
      if (within.startsWith("..") || isAbsolute(within))
        return problem(404, `no ${segments.join("/")} in page ${slug}`);
      const raw = await readFile(actual);
      const bytes =
        segments.length === 1 && segments[0] === "index.html"
          ? withPageKey(raw.toString("utf8"), page, native)
          : raw;
      return new Response(bytes, {
        headers: {
          "content-type": PAGE_MEDIA[extname(path).toLowerCase()] ?? "application/octet-stream",
          "cache-control": native ? "no-store" : "no-cache",
        },
      });
    } catch (error) {
      if (isMissing(error) || (error as { code?: string }).code === "EISDIR")
        return problem(
          404,
          segments.length === 1 && segments[0] === "index.html"
            ? `no page ${slug}: a page is a folder ${dir} holding an index.html`
            : `no ${segments.join("/")} in page ${slug}`,
        );
      throw error;
    }
  }

  function sse(request: Request, state: PageState, after: number) {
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

  async function target(
    page: string,
    state: PageState,
    content?: TargetContent,
  ): Promise<PageTargetReading> {
    const actDoor = pageActDoor(page);
    const binding = state.binding();
    const native = content && "surface" in content ? content : undefined;
    const slot = permissionSlot(binding.slots.default, native);
    const sessions = await live.sessions();
    const scoped = content ? resolveContent(content, sessions) : null;
    if (scoped && !native && scoped.kind !== "resolved")
      throw Error("The Page's project scope changed. Reopen the Page.");
    let resolution: PageTargetReading["resolution"] =
      native && scoped ? scoped : resolveSlot(slot, sessions);
    const documentKey =
      resolution.kind === "resolved" && resolution.target.kind === "document"
        ? resolution.target.key
        : undefined;
    const ref = lifetimeOf(resolution);
    const title = documentKey
      ? (sessions
          .filter((session) => !native || session.session === native.session)
          .flatMap((session) => session.documents ?? [])
          .find((doc) => doc.key === documentKey)?.title ?? "")
      : "";
    const podId = parseContributionKey(page)?.packageId;
    const model =
      pods && podId
        ? (await listPackages({ podsRoots: pods, packageId: podId })).packages.find(
            (pod) => pod.id === podId,
          )?.for
        : undefined;
    if (model && ref && documentKey) {
      const response = await cross(
        page,
        slot,
        false,
        ref,
        "/pages/target",
        "/call",
        {
          [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(documentKey),
          [HOST_RPC_DOCUMENT_FENCE_HEADER]: encodeURIComponent(JSON.stringify(ref.fence)),
          ...(native && { [HOST_RPC_BRIDGE_SESSION_HEADER]: native.session }),
        },
        {
          key: "revit.detail.elements",
          request: {
            query: {
              kind: "ElementReferences",
              elementIds: model.probes.map((probe) => probe.elementId),
            },
          },
        },
      );
      if (!response.ok) throw Error(await response.text());
      const message = wrongPodModel(model, await response.json());
      if (message) resolution = { kind: "refused", reason: "wrong-model", message };
    }
    let write: PageWrite | null =
      slot.kind === "none" ? { kind: "read", refusal: unboundRefusal(actDoor) } : null;
    if (resolution.kind === "refused")
      write = {
        kind: "read",
        refusal: { code: "wrong-model", door: actDoor, reason: resolution.message },
      };
    if (resolution.kind === "resolved")
      try {
        const basis = admitPage(
          slot,
          resolution.target,
          actDoor,
          false,
          samePin(binding.pinLifetimes.default, ref) && ref ? { page, target: ref } : undefined,
        );
        write = basis?.kind === "person-pin" ? { kind: "human" } : { kind: "pea" };
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        write = { kind: "read", refusal: error.refusal };
      }
    return {
      page,
      slot: "default",
      binding: binding.slots.default,
      resolution,
      document: documentKey ? { key: documentKey, title } : null,
      write,
    };
  }

  /**
   * Only the page itself (its own browser) or a person drives its doors. Pea reaches a page
   * through its shelf; a Pea or MCP context here would borrow a binding that is not its own.
   */
  function doorRefusal(door: string, caller: Caller): Refusal | null {
    if (caller.kind === "page" || caller.kind === "human") return null;
    return caller.kind === "anonymous"
      ? {
          code: "context.missing",
          door,
          reason: `Refused at ${door}: no caller context. A Page's doors answer its own browser.`,
        }
      : {
          code: "page.binding-not-yours",
          door,
          reason: `Refused at ${door}: a Page's doors answer its own browser; a ${caller.kind} call would borrow a binding that is not its own.`,
        };
  }

  /** One crossing as the page, under a context minted for this request and retired after it. */
  async function cross(
    page: string,
    slot: PageChoice,
    humanBound: boolean,
    target: DocumentActTarget | null,
    door: string,
    path: "/call" | typeof capabilityActPath,
    headers: Record<string, string>,
    body: unknown,
    boundScriptRead = false,
    nativeRead: DocumentActTarget | null = null,
  ) {
    const minted = mintPageDoor(page, slot, door, humanBound, target, boundScriptRead, nativeRead);
    try {
      return await live.forward(
        path,
        { ...headers, [HOST_CONTEXT_HEADER]: minted.token, [HOST_RPC_ORIGIN_HEADER]: page },
        body,
      );
    } finally {
      minted.retire();
    }
  }

  const stalePageAct = (door: string) =>
    refused({
      code: "stale-fence",
      door,
      reason: "The document opening changed. Read it again before acting.",
    });

  async function door(
    verb: "call" | "act",
    slug: string,
    state: PageState,
    page: string,
    request: Request,
    caller: Caller,
    view?: NativePageView,
  ) {
    const at = `/pages/${slug}/${verb}`;
    const who = doorRefusal(at, caller);
    if (who) return refused(who);
    const raw: unknown = await request.json().catch((error) => {
      console.error("pages-route: asynchronous operation failed", error);
      return undefined;
    });
    const binding = state.binding();
    const slot = permissionSlot(binding.slots.default, view);
    // A person's pin consents to its resolved document (ADR 0043).
    const humanBound = (ref: DocumentActTarget | null) =>
      samePin(binding.pinLifetimes.default, ref);
    try {
      const scoped = view ? resolveContent(view, await live.sessions()) : null;
      if (
        scoped &&
        scoped.kind !== "resolved" &&
        (view?.opening || scoped.kind !== "choose" || scoped.reason !== "missing")
      )
        return unresolved(at, scoped, "Reopen the Revit Page.");
      if (verb === "call") {
        const body = callBodySchema.safeParse(raw);
        if (!body.success) return problem(400, "a page call is { key, request? }");
        const resolution = scoped ?? resolveSlot(slot, await live.sessions());
        if (resolution.kind !== "resolved") return unresolved(at, resolution);
        const target = resolution.target.kind === "document" ? resolution.target : null;
        const ref = lifetimeOf(resolution);
        const expected = body.data.expectedDocument;
        if (expected && !samePin(expected, ref)) return stalePageAct(at);
        const fence = expected?.fence ?? view?.opening?.fence;
        const response = await cross(
          page,
          slot,
          humanBound(ref),
          ref,
          at,
          "/call",
          {
            ...(target?.key && { [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(target.key) }),
            ...(fence && {
              [HOST_RPC_DOCUMENT_FENCE_HEADER]: encodeURIComponent(JSON.stringify(fence)),
            }),
            ...(view && { [HOST_RPC_BRIDGE_SESSION_HEADER]: view.session }),
          },
          {
            key: bareOp(body.data.key),
            ...(body.data.request === undefined ? {} : { request: body.data.request }),
          },
        );
        if (expected && response.ok) {
          const key = response.headers.get("x-pe-resolved-document-key");
          const fence = response.headers.get("x-pe-resolved-fence");
          // Exact reads use the lifetime that answered, including a reused retained reply.
          const answered =
            key && fence
              ? documentActTargetSchema.safeParse({
                  key: decodeURIComponent(key),
                  fence: JSON.parse(decodeURIComponent(fence)),
                }).data
              : undefined;
          if (!samePin(answered, expected)) return stalePageAct(at);
        }
        return response;
      }
      const body = actBodySchema.safeParse(raw);
      if (!body.success) return problem(400, "a page act is { key, input?, mode? }");
      const { input, mode, id, expectedDocument: expected } = body.data;
      const surface = view?.surface ?? "web";
      const key = body.data.key.includes(":") ? body.data.key : `op:${body.data.key}`;
      const kind = doCapabilityKindOf(key);
      if (!kind) return problem(400, "Expected a canonical Do key");
      if ((kind === "tool" || kind === "page") && !expected) {
        const resolved =
          scoped ?? (slot.kind === "none" ? null : resolveSlot(slot, await live.sessions()));
        const target =
          resolved?.kind === "resolved"
            ? resolved.target
            : view
              ? { kind: "session", session: view.session }
              : undefined;
        return cross(
          page,
          slot,
          false,
          null,
          at,
          capabilityActPath,
          {},
          { key, input, surface, id, target },
        );
      }
      if (slot.kind === "none" && !scoped) return refused(unboundRefusal(at));
      const sessions = scoped ? [] : await live.sessions();
      const exact = scoped ?? resolveSlot(slot, sessions, expected);
      const resolution = exact.kind === "resolved" ? exact : resolveSlot(slot, sessions);
      if (resolution.kind !== "resolved") return unresolved(at, resolution);
      const ref = lifetimeOf(resolution);
      if ((resolution.target.kind === "document" || expected) && !samePin(expected, ref))
        return stalePageAct(at);
      const target = expected
        ? { ...resolution.target, kind: "document" as const, ...expected }
        : resolution.target;
      const sent = capabilityActRequestSchema.safeParse({ key, input, surface, target, mode, id });
      if (!sent.success) return problem(400, "Invalid Do request");
      // Script admission uses the mode resolved from the captured Pod, including for full runs.
      if (kind !== "script")
        admitPage(
          slot,
          target,
          at,
          false,
          humanBound(ref) && ref ? { page, target: ref } : undefined,
        );
      return await cross(
        page,
        slot,
        humanBound(ref),
        ref,
        at,
        capabilityActPath,
        {},
        sent.data,
        kind === "script",
        kind === "script" ? (view?.opening ?? null) : null,
      );
    } catch (error) {
      if (error instanceof Refused) return refused(error.refusal);
      throw error;
    }
  }

  /**
   * `page.bind`: a person binds anything; Pea (or an MCP client) only pins a
   * document open in one of Pea's own Revits.
   */
  async function bind(
    slug: string,
    state: PageState,
    page: string,
    request: Request,
    caller: Caller,
  ) {
    const at = peRouteUrl("page.bind", { params: { slug } });
    const parsed = pageChoiceSchema.safeParse(
      await request.json().catch((error) => {
        console.error("pages-route: asynchronous operation failed", error);
        return undefined;
      }),
    );
    if (!parsed.success) return problem(400, "a binding is { kind: pinned, key } | { kind: none }");
    const slot = parsed.data;
    if (caller.kind === "anonymous")
      return refused({
        code: "context.missing",
        door: at,
        reason: `Refused at ${at}: no caller context; binding a Page is a person's act, or Pea pinning its own document.`,
      });
    if (caller.kind === "page")
      return refused({
        code: "human.only",
        door: at,
        reason: `Refused at ${at}: a Page cannot bind itself; Bind… opens the picker.`,
      });
    const resolution = slot.kind === "pinned" ? resolveSlot(slot, await live.sessions()) : null;
    const lifetime = lifetimeOf(resolution);
    if (caller.kind !== "human") {
      if (!lifetime || documentAcquisition(lifetime) === null)
        return refused({
          code: "page.binding-not-yours",
          door: at,
          reason: "Pea may pin a Page only to a document it acquired.",
        });
    }
    const current = state.binding();
    const pinLifetimes = { ...current.pinLifetimes };
    if (lifetime && caller.kind === "human") pinLifetimes.default = lifetime;
    else delete pinLifetimes.default;
    state.writeBinding({
      pinLifetimes,
      slots: { ...current.slots, default: slot },
      boundBy: { ...current.boundBy, default: caller.kind === "human" ? "human" : "agent" },
    });
    if (
      current.boundBy?.default === "human" &&
      current.slots.default?.kind === "pinned" &&
      (caller.kind !== "human" ||
        slot.kind !== "pinned" ||
        slot.key !== current.slots.default.key ||
        !samePin(current.pinLifetimes.default, lifetime))
    )
      emitPagePinRevoke(page);
    return json(await target(page, state));
  }

  const targetReader = async (slug: string, content?: TargetContent) => {
    const where = pageKeyOf(slug) ? await dirOf(slug) : null;
    if (!where) throw Error(`no page ${slug}`);
    const state = stateOf(where);
    return {
      read: () => target(where.key, state, content),
      subscribe: (send: () => void) => [
        live.subscribeInventory?.(() => send()) ?? (() => {}),
        state.hear((event) => {
          if (event === "binding") send();
        }),
      ],
    };
  };

  return Object.assign(
    (request: Request, requestWait?: DiscoveryWait, native?: NativeRequest) =>
      handle(request, requestWait, native).catch((error: unknown) => {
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
      }),
    {
      targetReader,
      observeTarget: (slug: string, publish: (result: DemandValue<PageTargetReading>) => void) =>
        followPageTarget(() => targetReader(slug), publish),
    },
  );
  async function handle(
    request: Request,
    requestWait?: DiscoveryWait,
    native?: NativeRequest,
  ): Promise<Response> {
    const caller = currentCaller();
    const url = new URL(request.url);
    if (url.pathname === peRoutes["page.publish"].path && request.method === "POST") {
      if (caller.kind !== "human" && caller.kind !== "pea")
        return problem(403, "Page publication requires a human or Pea caller");
      const input = peRoutes["page.publish"].body.safeParse(await request.json());
      if (!input.success) return problem(400, input.error.message);
      try {
        if (!journal) throw Error("Page publication requires ActionJournalService.");
        const owner = journal;
        // This door mints its own id, so it cannot re-send one. A caller that retries (Pea) goes
        // through `actions.admit`, where the replay guard sees the re-send.
        const id = randomUUID();
        await owner.invoke(
          { id, key: "page.publish", target: { kind: "host" }, input: input.data },
          { caller, basis: null },
        );
        const row = await owner.wait(id);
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
    if (parts[0] === "pe") {
      const [, , slug = "", verb, ...more] = parts;
      const where = await dirOf(slug, requestWait);
      if (!where || verb !== "binding" || more.length || request.method !== "PUT")
        return problem(
          404,
          `the binding door is ${peRoutes["page.bind"].method} ${peRoutes["page.bind"].path}`,
        );
      return bind(slug, stateOf(where), where.key, request, caller);
    }
    const wantsHtml = (request.headers.get("accept") ?? "").includes("text/html");
    if (parts.length === 1)
      return wantsHtml
        ? listPage(await list(requestWait))
        : json({ root: [root].flat(), pages: await list(requestWait) });
    const [, slug = "", ...rest] = parts;
    const library = request.method === "GET" ? pageLibrary(url.pathname) : null;
    if (library !== null)
      return new Response(library, {
        headers: {
          "content-type": PAGE_MEDIA[extname(url.pathname)]!,
          "cache-control": "no-cache",
        },
      });
    if (!pageKeyOf(slug))
      return problem(
        400,
        "a page slug is its folder name (letters, digits, '.', '_', single '-'); a pod's page is <id>--<page>",
      );
    const where = await dirOf(slug, requestWait);
    if (!where) return problem(404, `no page ${slug}: no admitted package contributes it`);
    if (rest.length === 0 && !url.pathname.endsWith("/"))
      return Response.redirect(`${url.origin}/pages/${slug}/${url.search}`, 308); // relative links need the slash
    const state = stateOf(where);
    const verb = rest.length === 1 ? rest[0] : undefined;
    if (verb === "export" && (request.method === "GET" || request.method === "POST")) {
      const sent: unknown =
        request.method === "POST"
          ? await request.json().catch((error) => {
              console.error("pages-route: asynchronous operation failed", error);
              return undefined;
            })
          : {};
      const parsed = peRoutes["page.export"].body.safeParse(sent);
      if (!parsed.success)
        return problem(400, "a Page export is {}; destination paths are host-owned");
      try {
        const result = await exportPage({
          directory: where.dir,
          exports: stateDirectory(stored, basename(where.state), "exports"),
          page: where.key,
          exportedAt: new Date().toISOString(),
          document: (await target(where.key, state)).document,
          events: await state.rows(),
          library: async (path) => {
            const text = pageLibrary(path);
            if (text === null) throw Error(`Page export has an unsupported host library: ${path}`);
            return text;
          },
        });
        return new Response(result.html, {
          headers: {
            "content-type": PAGE_MEDIA[".html"]!,
            "content-disposition": `attachment; filename="${slug}.html"`,
            "x-pe-export-sha256": result.sha256,
            "cache-control": "no-store",
          },
        });
      } catch (error) {
        return problem(422, error instanceof Error ? error.message : "Page export failed");
      }
    }
    if (verb === "state" && request.method === "GET") {
      let agent = {};
      let agentError;
      try {
        agent = await state.agent();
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
      if (originOf(caller) === "agent")
        return problem(403, "only a Page or person publishes its text");
      const parsed = peRoutes["page.text"].body.safeParse(await request.json().catch(() => null));
      if (!parsed.success) return problem(400, parsed.error.message);
      if (!(await state.writeText(parsed.data)))
        return problem(409, "text seq is ahead of the log or older than the saved text");
      return new Response(null, { status: 204 });
    }
    if (verb === "events" && request.method === "POST") {
      const event: unknown = await request.json().catch((error) => {
        console.error("pages-route: asynchronous operation failed", error);
        return undefined;
      });
      if (typeof event !== "object" || event === null || Array.isArray(event))
        return problem(400, "an event is one JSON object");
      if (originOf(caller) === "agent") {
        let agent;
        try {
          agent = await state.agent();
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
      return json(await state.append(event, originOf(caller)), 201);
    }
    if (verb === "target" && request.method === "GET")
      return json(await target(where.key, state, native?.view));
    if ((verb === "call" || verb === "act") && request.method === "POST")
      return door(verb, slug, state, where.key, request, caller, native?.view);
    if (verb === "events" && request.method === "GET") {
      const after = Number(
        url.searchParams.get("after") ?? request.headers.get("last-event-id") ?? 0,
      );
      return sse(request, state, Number.isFinite(after) ? after : 0);
    }
    if (request.method !== "GET")
      return problem(405, `${request.method} has no meaning on a page file`);
    if (
      request.method === "GET" &&
      request.headers.get("sec-fetch-dest") === "document" &&
      // The native strip mounts the canonical Page beside its own control.
      native?.view.surface !== "revit-strip" &&
      (rest.length === 0 || (rest.length === 1 && rest[0] === "index.html"))
    )
      return new Response(null, {
        status: 302,
        headers: {
          location: routeAddress("bind").link(
            { page: oneName(slug), view: true, query: Object.fromEntries(url.searchParams) },
            routeAddress("bind").read(Object.fromEntries(url.searchParams)).carry,
          ),
        },
      });
    return file(
      slug,
      where.dir,
      where.key,
      rest.length ? rest : ["index.html"],
      native?.proof ? { proof: native.proof, surface: native.view.surface } : undefined,
    );
  }
}

export const PageDoors = Context.Service<{
  fetch: (request: Request) => Promise<Response>;
  observe: (web: Request, fallback: ResourceObserver) => ResourceObserver;
}>("PageDoors");

const pageDoors = (
  root: (pointer?: string | null) => PagesRoots = productPagesRoots,
  pods: (pointer?: string | null) => PodsRoots = productPodsRoots,
) =>
  Layer.effect(
    PageDoors,
    Effect.gen(function* () {
      const { address } = yield* HttpServer.HttpServer;
      const base = `http://127.0.0.1:${address._tag === "UnixPathAddress" ? 0 : address.port}`;
      const bridge = Option.getOrUndefined(yield* Effect.serviceOption(RevitBridge));
      const live: PageLive = {
        subscribeInventory:
          bridge &&
          ((notify) =>
            bridge.subscribe((event) => {
              if (
                event.kind === "connected" ||
                event.kind === "disconnected" ||
                (event.kind === "state-sync" &&
                  (event.openedDocuments?.length || event.closedDocuments?.length))
              )
                notify();
            })),
        sessions: async () =>
          bridge
            ? (await runSdkBoundary(bridge.list)).flatMap((s) =>
                s.connected && s.sessionId
                  ? [{ session: s.sessionId, documents: s.state?.openDocuments ?? null }]
                  : [],
              )
            : [],
        // Back through this host's own front door, so `/call` and `/actions` decide as for anyone.
        forward: (path, headers, body) =>
          fetch(`${base}${path}`, {
            method: "POST",
            headers: { "content-type": "application/json", ...headers },
            body: JSON.stringify(body),
          }),
      };
      const journal = yield* ActionJournalService;
      // Page requests wait for content roots without holding up host startup.
      const rootsOwner = acquireContentRoots();
      yield* Effect.addFinalizer(() => Effect.sync(rootsOwner.close));
      const handlers = new Map<string, ReturnType<typeof createPagesHandler>>();
      const proofs = nativeViewProofs();
      const pageReferrer = (web: Request) => {
        const source = URL.parse(web.headers.get("referer") ?? "");
        return source?.origin === new URL(web.url).origin ||
          web.headers.get("sec-fetch-site") === "same-origin"
          ? source
          : null;
      };
      const admitNativeView = (
        proof: string,
        slug: string | undefined,
        caller: Caller,
        source: URL | null,
      ) => {
        if (
          caller.kind !== "page" ||
          !slug ||
          caller.page !== pageKeyOf(slug) ||
          source?.pathname !== `/pages/${slug}/`
        )
          return;
        const view = proofs.read(proof);
        return view?.page === caller.page && view.source === source.href ? view : undefined;
      };
      const nativeRefusal = (door: string) =>
        refused({
          code: "page.binding-not-yours",
          door,
          reason: "This native view could not be verified. Reopen the Revit Page.",
        });
      const findOpening = (scope: ReturnType<typeof readSessionScope>) =>
        bridge ? runSdkBoundary(targetHomeDocument(bridge, scope)) : undefined;
      const ready = async (pointer: string | null | undefined) => {
        if (root !== productPagesRoots && pods !== productPodsRoots) return;
        await contentRootsReady(pointer);
        if (!contentHomes().some((home) => home.tier === "user"))
          throw new ContentHomeUnavailable();
      };
      const pagesFor = (pointer: string | null | undefined, podRoots: PodsRoots) => {
        const roots = root(pointer);
        const key = JSON.stringify([roots, podRoots]);
        let pages = handlers.get(key);
        if (!pages) {
          pages = createPagesHandler(roots, podRoots, live, journal, undefined, pointer);
          handlers.set(key, pages);
        }
        return pages;
      };
      const fetchPage = async (request: Request) => {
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
            resolve(json({ code: error.code, error: error.message, message: error.message }, 503));
          }, packageDiscoveryTimeoutMs);
        });
        const resolvePage = async () => {
          const scope = readSessionScope(Object.fromEntries(request.headers));
          const url = new URL(request.url);
          const route = matchPeRoute(request.method, url.pathname);
          const proof = request.headers.get(nativeViewHeader);
          const slug = /^\/pages\/([^/]+)\/$/.exec(url.pathname)?.[1];
          const page = slug && pageKeyOf(slug);
          const caller = currentCaller();
          const claim = nativeViewClaim(proof);
          if (claim) {
            if (
              !page ||
              request.method !== "GET" ||
              caller.kind !== "human" ||
              caller.via !== "cli" ||
              !scope.bridgeSessionId
            )
              return nativeRefusal(url.pathname);
            const { documentKey: key, documentFence: fence, bridgeSessionId: session } = scope;
            const opened = key && fence ? await findOpening(scope) : undefined;
            if (
              (key && !opened) ||
              (!key &&
                !(await live.sessions()).some((candidate) => candidate.session === session)) ||
              (url.searchParams.has("target") && url.searchParams.get("target") !== key) ||
              (url.searchParams.has("session") && url.searchParams.get("session") !== session)
            )
              return nativeRefusal(url.pathname);
            const pointer = opened?.document.projectHome ?? null;
            if (
              claim.surface === "revit-strip" &&
              (await readRibbonTier(claim.tier, pointer)).page?.key !== page
            )
              return nativeRefusal(url.pathname);
            return Response.json(
              {
                proof: proofs.issue({
                  page,
                  source: claim.origin + url.pathname + url.search,
                  session,
                  pointer,
                  opening: key && fence ? { key: documentKeySchema.parse(key), fence } : null,
                  ...(claim.surface === "revit-strip"
                    ? { surface: claim.surface, tier: claim.tier }
                    : { surface: claim.surface }),
                }),
              },
              { headers: { "cache-control": "no-store" } },
            );
          }
          let native: NativeRequest | undefined;
          if (proof !== null) {
            if (route && ["page.target", "page.call", "page.act"].includes(route.id)) {
              const view = admitNativeView(proof, route.params.slug, caller, pageReferrer(request));
              if (view) native = { view };
            } else if (page && request.method === "GET") {
              const view = proofs.read(proof);
              const dest = request.headers.get("sec-fetch-dest");
              const origin =
                view?.surface === "revit-pane" ? pageReferrer(request)?.origin : url.origin;
              if (
                view?.page === page &&
                origin &&
                view.source === origin + url.pathname + url.search &&
                dest === (view.surface === "revit-strip" ? "document" : "iframe")
              ) {
                const current = resolveContent(view, await live.sessions());
                if (
                  current.kind === "resolved" ||
                  (!view.opening && current.kind === "choose" && current.reason === "missing")
                )
                  native = { view, proof };
              }
            }
            if (!native) return nativeRefusal(url.pathname);
          }
          const view = native?.view;
          // A browser follows the document-scoped Page URL without RPC headers. Its own assets
          // and Page doors inherit that content scope from the same Page's referrer.
          const referrer = URL.parse(request.headers.get("referer") ?? "");
          const pagePath = /^\/pages\/[^/]+/.exec(url.pathname)?.[0];
          const samePage =
            referrer?.origin === url.origin &&
            pagePath &&
            referrer.pathname.startsWith(`${pagePath}/`);
          const query = url.searchParams.has("target")
            ? url.searchParams
            : samePage
              ? referrer.searchParams
              : null;
          const documentKey = documentKeySchema.safeParse(query?.get("target")).data;
          const selected =
            scope.documentKey || !documentKey
              ? scope
              : {
                  ...scope,
                  documentKey,
                  bridgeSessionId: scope.bridgeSessionId ?? query?.get("session") ?? undefined,
                };
          const opened = view ? undefined : await findOpening(selected);
          const pointer = view ? view.pointer : opened?.document.projectHome;
          try {
            await ready(pointer);
          } catch (error) {
            if (!(error instanceof ContentHomeUnavailable)) throw error;
            return json(
              { code: error.code, error: error.message, message: error.message },
              error.status,
            );
          }
          if (expired) return timeout;
          podRoots = pods(pointer);
          const pageHandler = pagesFor(pointer, podRoots);
          const answer = (input: Request) => pageHandler(input, discoveryWait, native);
          return route ? servePeRoute(request, answer) : answer(request);
        };
        try {
          return await Promise.race([resolvePage(), timeout]);
        } finally {
          clearTimeout(timer);
        }
      };
      const observe = (web: Request, fallback: ResourceObserver): ResourceObserver => {
        const streamCaller = currentCaller();
        return (request, publish, after, subscription) => {
          if (request.kind !== "page-target") return fallback(request, publish, after);
          // Bind can change routes while its tab keeps the same connection.
          const sourceRequest = subscription ?? web;
          const caller = subscription ? currentCaller() : streamCaller;
          const referrer = pageReferrer(sourceRequest);
          const proof = new URL(sourceRequest.url).searchParams.get(nativeViewQuery);
          const { slug } = request;
          const admitted = (async (): Promise<TargetContent | undefined> => {
            if (proof !== null) {
              const view = admitNativeView(proof, slug, caller, referrer);
              if (!view)
                throw Error("This native view could not be verified. Reopen the Revit Page.");
              return view;
            }
            const bind = routeAddress("bind");
            const binding =
              caller.kind === "human" && referrer?.pathname === bind.path
                ? bind.read(Object.fromEntries(referrer.searchParams)).page
                : null;
            if (caller.kind === "page" && (caller.page !== pageKeyOf(slug) || !referrer))
              throw Error("A Page can follow only its own target.");
            const query =
              caller.kind === "page"
                ? referrer?.searchParams
                : binding && nameOf(binding.page) === slug
                  ? new URLSearchParams(binding.query)
                  : null;
            const target = query?.get("target") ?? null;
            const session = target === null ? null : (query?.get("session") ?? null);
            if (
              request.opening &&
              (!binding ||
                !query ||
                request.opening.target !== target ||
                request.opening.session !== session)
            )
              throw Error("The Page subscription does not match the current Bind opening.");
            if (target === null) return;
            const key = documentKeySchema.parse(target);
            const match = await findOpening({
              documentKey: key,
              bridgeSessionId: session ?? undefined,
            });
            if (!match?.document.fence) throw Error("The Page's document opening is unavailable.");
            return {
              opening: { key, fence: match.document.fence },
              session: match.sessionId,
              pointer: match.document.projectHome ?? null,
            };
          })();
          return followPageTarget(
            async () => {
              const content = await admitted;
              const pointer = content?.pointer;
              await ready(pointer);
              return pagesFor(pointer, pods(pointer)).targetReader(slug, content);
            },
            (result) => publish(resourceSnapshot(readingKey(request), result)),
          );
        };
      };
      return PageDoors.of({ fetch: fetchPage, observe });
    }),
  );

export const pageDoorsLive = pageDoors();
export const pagesRoute = (
  root: (pointer?: string | null) => PagesRoots = productPagesRoots,
  pods: (pointer?: string | null) => PodsRoots = productPodsRoots,
) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      const pages = yield* PageDoors;
      const handler = HttpEffect.fromWebHandler(pages.fetch);
      // One registration claims the bare `/pages` too (a second `add` is refused at boot; see captures).
      const files = requireHostMount("*", "/pages/*", "File");
      yield* router.add(files.method, files.path, handler);
      const legacyExport = requireHostMount("GET", peRoutes["page.export"].path, "File");
      yield* router.add(legacyExport.method, legacyExport.path, handler);
      for (const route of Object.values(httpRoutes)) {
        if (route.owner !== "pages") continue;
        const declared = requirePeMount(
          route.method,
          route.path,
          peMountKind(route.method, route.path),
        );
        yield* router.add(declared.method, declared.path, handler);
      }
    }),
  ).pipe(
    Layer.provide(
      root === productPagesRoots && pods === productPodsRoots
        ? pageDoorsLive
        : pageDoors(root, pods),
    ),
  );
