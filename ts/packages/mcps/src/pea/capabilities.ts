import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { isDeepStrictEqual } from "node:util";
import { linkedCatalog } from "./product-catalog.generated.ts";
import {
  discoveryMachine,
  capabilityPrincipals,
  defaultCapabilityIcon,
  capabilityRecentSchema,
  type Machine,
  type Capability,
  type CapabilityIcon,
  type CapabilityCatalog,
  type CapabilityRecent,
  type CapabilitySearch,
  type CapabilitySourceStatus,
  type DocumentKey,
  type RouteStateSpec,
  type AdmittedListing,
  type PackageProjection,
} from "@pe/agent-contracts";
import { commands } from "./product-actions.generated.ts";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import { contextFetch as fetch } from "@pe/runtime/context";
import { z } from "zod";
import { opRow, dynamicCapabilityProvider, podCapabilities } from "./capability-projections.ts";
import type { HostOperationDefinition } from "@pe/host-contracts/contracts";
import {
  HOST_RPC_SDK_SESSION_HEADER,
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
} from "@pe/host-contracts/operation-types";
import { isTsOnlyOperationKey, tsOnlyOperationCatalog } from "./product-operations.generated.ts";
import type { SkillSnapshot } from "./skill-publication.ts";
import type { RouteRegistration } from "./routes.ts";

type OpsCatalogEntry = HostOperationDefinition & {
  principal?: readonly import("@pe/agent-contracts").Principal[];
};

export interface CapabilitySources {
  ops: readonly OpsCatalogEntry[];
  availabilityKnown?: boolean;
  routes: readonly RouteStateSpec<z.ZodType>[];
  packages: readonly PackageProjection[];
  skills: readonly SkillSnapshot[];
  pages?: readonly Capability[];
  scriptIcons?: ReadonlyMap<string, CapabilityIcon>;
  /** Agent policy of an admitted route's fields (the host workspace's admission), else null. */
  /** Live registrations from the workspace's admission owner; withdrawn routes are absent. */
  admittedRoutes?: () => readonly AdmittedListing[];
}

/** Pure projection, ordered by compiled operations/routes, packaged content and scratch Pages. */
export function buildCapabilities(sources: CapabilitySources): Capability[] {
  const generated = new Map<string, OpsCatalogEntry>(
    hostOpCatalog.map((op) => [op.key, op as OpsCatalogEntry]),
  );
  for (const op of tsOnlyOperationCatalog) generated.set(op.key, op);
  const hidden = new Set(
    Object.values(commands).flatMap(
      (command) => (command as import("@pe/agent-contracts").Command).native ?? [],
    ),
  );
  return [
    ...[...generated.values()]
      .filter((op) => !op.internal && !hidden.has(op.key) && !Object.hasOwn(commands, op.key))
      .map((op) => ({
        ...opRow(op),
        availability: {
          state:
            isTsOnlyOperationKey(op.key) || sources.ops.some((live) => live.key === op.key)
              ? ("available" as const)
              : sources.availabilityKnown
                ? ("unavailable" as const)
                : ("unknown" as const),
        },
      })),
    ...[...linkedCatalog().entries.values()].flatMap((entry): Capability[] => {
      const row = entry.discovery;
      if (!row) return [];
      const kind = row.key.startsWith("route:") ? "route-command" : "op";
      return [
        {
          ...row,
          kind,
          icon: defaultCapabilityIcon(kind),
          needs: row.needs as Capability["needs"],
          effect: row.effect === "command" ? "command" : "query",
          mutates: row.effect === "command",
          principal: row.principal ? [...row.principal] : capabilityPrincipals(false),
          finds: row.finds ? [...row.finds] : undefined,
          source: "catalog",
          rank: 2,
        },
      ];
    }),
    ...dynamicCapabilityProvider(sources),
  ];
}

// SDK resolution allows 30 s before native catalog dispatch; host-only sources keep their 2 s budget.
const NATIVE_CATALOG_BUDGET_MS = 60_000;
// A failed recents read retries after this long instead of the recents' own cadence.
const RECENTS_RETRY_MS = 30_000;
const CATALOG_SCOPES = 8;
const HELD_REFRESH_MS = 5_000;
// The Revit command list is read on Revit's UI thread, so it is not re-read on every model change or
// poll: a model change marks it due at the next poll, and an unchanged model re-reads it this often.
// Postability is advisory here; Revit decides at the press (`revit.apply.command.execute`).
const REVIT_REFRESH_MS = 15_000;
// Model edits make the list due this long after the first of a burst, for every reader: a search
// prompted by the edit's own catalog change finds it not yet due.
// Short: a stale "unavailable" greys a button that would work; a read costs tens of ms (icon cache).
const REVIT_EDIT_SETTLE_MS = 1_500;

export interface CapabilityCatalogSource {
  read(scope?: HostSessionScope, revalidateRevit?: boolean): Promise<CapabilityCatalog>;
  search(
    scope: HostSessionScope,
    mode: "revit" | "actions",
    revalidate?: boolean,
  ): Promise<CapabilitySearch>;
  changed(event: CatalogChange): Promise<void>;
  observe(listener: () => void, scope?: HostSessionScope): () => void;
  revitCommandIcon(hash: string): Buffer | null;
}

export type CapabilityContent = Pick<
  CapabilitySources,
  "packages" | "skills" | "pages" | "scriptIcons"
> & {
  diagnostics: CapabilityCatalog["diagnostics"];
  sources?: Partial<Pick<CapabilityCatalog["sources"], "packages" | "skills" | "pages">>;
};

type ListedRows = { rows: readonly Capability[]; status: CapabilitySourceStatus };
type RevitCommandListing = ListedRows & {
  bridgeSessionId?: string;
  icons?: ReadonlyMap<string, Buffer>;
};
type CatalogChange =
  | { kind: "content" }
  | { kind: "connected" | "disconnected"; sessionId: string }
  /** `documents`: an opening, binding or active document changed. `edits`: a model changed. */
  | { kind: "documents" | "edits"; sessionId: string; documentKeys?: readonly DocumentKey[] };
type NativeRows = {
  operations?: OpsCatalogEntry[];
  bridgeSessionId?: string;
  bridgeCatalogError?: string;
};
type PageBinding = { pointer: string | null; bridgeSessionId: string };
type ScopedPages = ListedRows & PageBinding;
type Sample<T> = { value: T; at: number };
type Source<T> = {
  wanted: number;
  settled: number;
  sample?: Sample<T>;
  flight?: Promise<void>;
  /** Model edits no landed read has seen: the first of the burst and the latest. */
  edited?: { first: number; last: number };
};

type Parts = {
  native: Source<NativeRows>;
  content: Source<CapabilityContent>;
  pages: Source<ScopedPages | undefined>;
  revit: Source<RevitCommandListing>;
};
type Entry = {
  scope: HostSessionScope;
  parts: Parts;
  readers: Map<object, () => void>;
  uses: number;
  routeRevision?: string;
  projection?: {
    native: NativeRows | undefined;
    content: CapabilityContent;
    pages: readonly Capability[] | undefined;
    checkingPages: boolean;
    availabilityKnown: boolean;
    routes: string;
    rows: Capability[];
  };
  timer?: ReturnType<typeof setInterval>;
};
const source = <T>(): Source<T> => ({ wanted: 0, settled: -1 });
const ready = { state: "ready" } as const;
const unknown = (reason: string) => ({ state: "unknown", reason }) as const;
const emptyContent: CapabilityContent = { packages: [], skills: [], diagnostics: [] };
const noRibbon = (reason: string): RevitCommandListing => ({ rows: [], status: unknown(reason) });
const targetRequired = "Select a Revit session and document to discover document capabilities.";
const hasCatalogTarget = (scope: HostSessionScope) =>
  Boolean(scope.documentKey && (scope.bridgeSessionId || scope.session));
const scopeKey = (scope: HostSessionScope) =>
  JSON.stringify([scope.bridgeSessionId, scope.documentKey, scope.documentFence, scope.session]);

function inSession(entry: Entry, sessionId: string): boolean {
  const { native, revit, pages } = entry.parts;
  const attachments = [
    entry.scope.bridgeSessionId,
    native.sample?.value.bridgeSessionId,
    revit.sample?.value.bridgeSessionId,
    pages.sample?.value?.bridgeSessionId,
  ];
  return (
    attachments.includes(sessionId) || attachments.every((attachment) => attachment === undefined)
  );
}

/** The scope owns every source sample, flight, subscription and ribbon icon. */
export function createCapabilityCatalogSource(options: {
  hostBaseUrl: string;
  registrations: readonly RouteRegistration[];
  /** The census as its owner last held it. The catalog never waits on a census: tools answer from
   *  registrations, and whether the census is current is the Machine reading's to say. */
  machine: () => Machine;
  content?: () => Promise<CapabilityContent>;
  /** A resolved opening may have no project pointer. Undefined means the opening could not be resolved. */
  pageScope?: (scope: HostSessionScope) => Promise<PageBinding | undefined>;
  pages?: (scope: HostSessionScope, pointer: string) => Promise<ListedRows>;
  revitCommands?: (scope: HostSessionScope) => Promise<RevitCommandListing>;
  admittedRoutes?: CapabilitySources["admittedRoutes"];
}): CapabilityCatalogSource {
  const base = options.hostBaseUrl.replace(/\/$/, "");
  const routes = options.registrations.map((registration) => registration.spec);
  const entries = new Map<string, Entry>();
  const recents = recentsSource(base);
  const routeRevision = (admitted = options.admittedRoutes?.() ?? []) =>
    JSON.stringify(admitted.map(({ work: _work, ...view }) => view));

  let trimScheduled = false;
  function scheduleTrim() {
    if (trimScheduled) return;
    trimScheduled = true;
    queueMicrotask(trim);
  }

  function trim() {
    trimScheduled = false;
    const idle = [...entries].filter(
      ([, entry]) =>
        !entry.uses &&
        !entry.readers.size &&
        !Object.values(entry.parts).some((part) => part.flight),
    );
    for (const [key] of idle.slice(0, Math.max(0, idle.length - CATALOG_SCOPES)))
      entries.delete(key);
  }

  function entryFor(scope: HostSessionScope): Entry {
    const key = scopeKey(scope);
    const entry = entries.get(key) ?? {
      scope,
      parts: {
        native: source<NativeRows>(),
        content: source<CapabilityContent>(),
        pages: source<ScopedPages | undefined>(),
        revit: source<RevitCommandListing>(),
      },
      readers: new Map(),
      uses: 0,
    };
    entries.delete(key);
    entries.set(key, entry);
    return entry;
  }

  async function use<T>(scope: HostSessionScope, read: (entry: Entry) => Promise<T>): Promise<T> {
    const entry = entryFor(scope);
    entry.uses++;
    try {
      return await read(entry);
    } finally {
      entry.uses--;
      scheduleTrim();
    }
  }

  const notify = (entry: Entry) => {
    for (const [token, listener] of [...entry.readers]) {
      if (!entry.readers.has(token)) continue;
      try {
        listener();
      } catch (error) {
        console.error("Capability catalog observer failed", error);
      }
    }
  };

  // Re-check project-home admission before displaying any cached Page for the opening.
  const pageBinding = async (scope: HostSessionScope) => {
    if (!hasCatalogTarget(scope) || !options.pageScope) return;
    try {
      return await options.pageScope(scope);
    } catch {
      return undefined;
    }
  };
  const pagePointer = async (scope: HostSessionScope) =>
    hasCatalogTarget(scope) && options.pageScope ? (await pageBinding(scope))?.pointer : null;

  const reads = {
    native: async (scope: HostSessionScope): Promise<NativeRows> => {
      if (!hasCatalogTarget(scope)) return { bridgeCatalogError: targetRequired };
      return fetchOps(base, scope).catch((error) => ({
        bridgeCatalogError: `did not answer: ${message(error)}`,
      }));
    },
    content: async (): Promise<CapabilityContent> => {
      try {
        return await (options.content?.() ?? emptyContent);
      } catch (error) {
        const problem = unknown(message(error));
        return { ...emptyContent, sources: { packages: problem, skills: problem, pages: problem } };
      }
    },
    pages: async (scope: HostSessionScope): Promise<ScopedPages | undefined> => {
      const binding = await pageBinding(scope);
      if (!binding) return;
      if (!binding.pointer || !options.pages) return { ...binding, rows: [], status: ready };
      try {
        return { ...(await options.pages(scope, binding.pointer)), ...binding };
      } catch (error) {
        return { ...binding, rows: [], status: unknown(message(error)) };
      }
    },
    revit: async (scope: HostSessionScope): Promise<RevitCommandListing> => {
      if (!hasCatalogTarget(scope)) return noRibbon(targetRequired);
      try {
        return await (options.revitCommands?.(scope) ??
          noRibbon("The Revit command source is unavailable."));
      } catch (error) {
        return noRibbon(message(error));
      }
    },
  };

  function refresh<T>(
    entry: Entry,
    part: Source<T>,
    read: (scope: HostSessionScope) => Promise<T>,
  ): Promise<void> {
    return (part.flight ??= Promise.resolve().then(async () => {
      for (;;) {
        const revision = part.wanted;
        const started = Date.now();
        const value = await read(entry.scope);
        if (revision !== part.wanted) continue;
        const previous = part.sample;
        const unchanged = previous && isDeepStrictEqual(previous.value, value);
        const before = !unchanged || pending(part) ? observedRows(entry) : undefined;
        part.sample = { value: unchanged ? previous.value : value, at: Date.now() };
        // This read saw the edits made before it started; one made while it was out is still owed.
        const { edited } = part;
        if (edited)
          part.edited =
            edited.last < started
              ? undefined
              : { ...edited, first: Math.max(edited.first, started) };
        part.settled = revision;
        publish(entry, before);
        // Retire in the same continuation as the last revision check. A synchronous
        // observer can invalidate here. A later observer must see an empty flight.
        if (part.settled !== part.wanted) continue;
        part.flight = undefined;
        scheduleTrim();
        return;
      }
    }));
  }

  function invalidateSource<T>(
    entry: Entry,
    part: Source<T>,
    read: (scope: HostSessionScope) => Promise<T>,
    withdraw?: T,
  ) {
    part.wanted++;
    if (withdraw !== undefined) part.sample = { value: withdraw, at: Date.now() };
    return refresh(entry, part, read);
  }

  const due = <T>(part: Source<T>, ms = HELD_REFRESH_MS) =>
    !part.sample || Date.now() - part.sample.at >= ms;
  const seen = <T>(part: Source<T>) => part.sample !== undefined || part.flight !== undefined;

  async function commands(entry: Entry, revalidate = false, waitForFirst = true) {
    if (!options.revitCommands || !hasCatalogTarget(entry.scope)) return;
    const part = entry.parts.revit;
    if (revalidate) await refresh(entry, part, reads.revit);
    else if (
      // A failed read retries at the usual cadence: its empty rows grey out buttons that work.
      due(
        part,
        part.sample?.value.status.state === "unknown" ? HELD_REFRESH_MS : REVIT_REFRESH_MS,
      ) ||
      (part.edited && Date.now() - part.edited.first >= REVIT_EDIT_SETTLE_MS)
    ) {
      const task = refresh(entry, part, reads.revit);
      if (!part.sample && waitForFirst) await task;
    }
  }

  const pending = <T>(part: Source<T>) => part.settled !== part.wanted;
  function ribbonRows(entry: Entry) {
    if (!options.revitCommands) return;
    const part = entry.parts.revit;
    // The last answer stands while a newer one is read: a re-read never greys the buttons out.
    // A disconnect withdraws it explicitly (see `changed`).
    const sample = part.sample?.value;
    if (sample) return sample;
    return noRibbon(hasCatalogTarget(entry.scope) ? "Reading Revit commands." : targetRequired);
  }

  function readParts(entry: Entry) {
    const { native, content, pages } = entry.parts;
    const cold: Promise<void>[] = [];
    if (!native.sample) cold.push(refresh(entry, native, reads.native));
    else if (hasCatalogTarget(entry.scope) && native.sample.value.bridgeCatalogError && due(native))
      void refresh(entry, native, reads.native);
    if (!content.sample) cold.push(refresh(entry, content, reads.content));
    if (hasCatalogTarget(entry.scope) && options.pages) {
      if (!pages.sample) cold.push(refresh(entry, pages, reads.pages));
      else if (due(pages)) void refresh(entry, pages, reads.pages);
    }
    return Promise.all(cold);
  }

  function scopedRows(
    entry: Entry,
    pointer: string | null | undefined,
    revit?: ListedRows,
    podRows: readonly Capability[] = [],
  ) {
    const { scope } = entry;
    const native = entry.parts.native.sample?.value;
    const content = entry.parts.content.sample?.value ?? emptyContent;
    const contentStatus = entry.parts.content.sample ? ready : unknown("Reading contributions.");
    const previousPages = entry.parts.pages.sample?.value;
    const pages = pointer && previousPages?.pointer === pointer ? previousPages : undefined;
    const pageRows = pointer === null ? content.pages : pages?.rows;
    const pageSource =
      pointer === null ? entry.parts.content : pages ? entry.parts.pages : undefined;
    const checkingPages = !!pageSource?.sample && pageSource.settled !== pageSource.wanted;
    const checkingStatus = unknown("Checking this Page again.");
    const availabilityKnown =
      native !== undefined && !native.bridgeCatalogError && !pending(entry.parts.native);
    const admitted = options.admittedRoutes?.() ?? [];
    const routeKey = routeRevision(admitted);
    let projection = entry.projection;
    if (
      !projection ||
      projection.native !== native ||
      projection.content !== content ||
      projection.pages !== pageRows ||
      projection.checkingPages !== checkingPages ||
      projection.availabilityKnown !== availabilityKnown ||
      projection.routes !== routeKey
    ) {
      projection = entry.projection = {
        native,
        content,
        pages: pageRows,
        checkingPages,
        availabilityKnown,
        routes: routeKey,
        rows: buildCapabilities({
          ...content,
          pages: checkingPages
            ? pageRows?.map((page) => ({ ...page, availability: checkingStatus }))
            : pageRows,
          ops: availabilityKnown ? (native.operations ?? []) : [],
          availabilityKnown,
          routes,
          admittedRoutes: () => admitted,
        }),
      };
    }
    return {
      bridgeSessionId: native?.bridgeSessionId,
      sources: {
        "route registry": ready,
        catalog: availabilityKnown
          ? ready
          : unknown(
              native?.bridgeCatalogError ??
                (hasCatalogTarget(scope) ? "Reading native operations." : targetRequired),
            ),
        packages: content.sources?.packages ?? contentStatus,
        skills: content.sources?.skills ?? contentStatus,
        pages: checkingPages
          ? checkingStatus
          : (pages?.status ??
            (pointer === null
              ? (content.sources?.pages ?? contentStatus)
              : pointer
                ? unknown("Reading Pages for this project.")
                : unknown("The Page target is unavailable."))),
        ...(revit ? { "Revit commands": revit.status } : {}),
      },
      diagnostics: content.diagnostics,
      capabilities: [...projection.rows, ...podRows, ...(revit?.rows ?? [])].filter(
        (row) => hasCatalogTarget(scope) || row.needs === "nothing" || row.needs === "session",
      ),
    };
  }

  function observedRows(entry: Entry) {
    if (!entry.readers.size) return;
    const pointer =
      hasCatalogTarget(entry.scope) && options.pageScope
        ? entry.parts.pages.sample?.value?.pointer
        : null;
    return scopedRows(entry, pointer, ribbonRows(entry));
  }

  function publish(entry: Entry, before: ReturnType<typeof observedRows>) {
    if (before && !isDeepStrictEqual(before, observedRows(entry))) notify(entry);
  }

  function currentRows(entry: Entry, pointer: string | null | undefined) {
    if (pointer && entry.parts.pages.sample?.value?.pointer !== pointer && options.pages)
      void refresh(entry, entry.parts.pages, reads.pages);
    const view = scopedRows(entry, pointer, ribbonRows(entry), podCapabilities());
    entry.routeRevision = entry.projection?.routes;
    return view;
  }

  async function changed(event: CatalogChange) {
    const tasks: Promise<void>[] = [];
    const affected: { entry: Entry; before: ReturnType<typeof observedRows> }[] = [];
    for (const entry of entries.values()) {
      if (
        event.kind !== "content" &&
        (!hasCatalogTarget(entry.scope) ||
          !inSession(entry, event.sessionId) ||
          ("documentKeys" in event &&
            event.documentKeys &&
            !event.documentKeys.some((key) => key === entry.scope.documentKey)))
      )
        continue;
      const count = tasks.length;
      const before = observedRows(entry);
      const { native, content, pages, revit } = entry.parts;
      if (event.kind === "content") {
        if (seen(content)) tasks.push(invalidateSource(entry, content, reads.content));
        if (seen(pages)) tasks.push(invalidateSource(entry, pages, reads.pages));
      } else {
        const nativeSample = native.sample?.value;
        const ribbonSample = revit.sample?.value;
        if (event.kind === "connected") {
          if (!nativeSample?.bridgeSessionId || nativeSample.bridgeCatalogError)
            tasks.push(invalidateSource(entry, native, reads.native));
          if (
            options.revitCommands &&
            (!ribbonSample?.bridgeSessionId || ribbonSample.status.state === "unknown")
          )
            tasks.push(invalidateSource(entry, revit, reads.revit));

          const pageSample = pages.sample?.value;
          if (
            options.pageScope &&
            (!pageSample?.bridgeSessionId || pageSample.status.state === "unknown")
          )
            tasks.push(refresh(entry, pages, reads.pages));
          if (tasks.length !== count) affected.push({ entry, before });
          continue;
        }
        if (event.kind === "disconnected") {
          const reason = "The Revit bridge attachment disconnected.";
          tasks.push(
            invalidateSource(
              entry,
              native,
              reads.native,
              nativeSample?.bridgeSessionId === event.sessionId
                ? { bridgeCatalogError: reason }
                : undefined,
            ),
          );
          if (options.revitCommands)
            tasks.push(
              invalidateSource(
                entry,
                revit,
                reads.revit,
                ribbonSample?.bridgeSessionId === event.sessionId ? noRibbon(reason) : undefined,
              ),
            );
          if (seen(pages)) {
            pages.sample = undefined;
            tasks.push(invalidateSource(entry, pages, reads.pages));
          }
        } else {
          tasks.push(invalidateSource(entry, native, reads.native));
          if (options.revitCommands) {
            // A model edit makes the list due REVIT_EDIT_SETTLE_MS after the first edit of a burst, not
            // now: a burst costs one read on Revit's UI thread. Another opening withdraws the old rows first.
            if (event.kind === "edits") {
              const now = Date.now();
              revit.edited = { first: revit.edited?.first ?? now, last: now };
            } else
              tasks.push(
                invalidateSource(
                  entry,
                  revit,
                  reads.revit,
                  revit.sample ? noRibbon("Reading Revit commands.") : undefined,
                ),
              );
          }
          if (options.pageScope) tasks.push(invalidateSource(entry, pages, reads.pages));
        }
      }
      if (tasks.length !== count) affected.push({ entry, before });
    }
    for (const { entry, before } of affected) publish(entry, before);
    await Promise.all(tasks);
  }

  return {
    changed,
    observe: (listener, scope = {}) => {
      const entry = entryFor(scope);
      const token = {};
      entry.readers.set(token, listener);
      if (entry.readers.size === 1) {
        entry.routeRevision ??= routeRevision();
        void commands(entry, false, false);
      }
      entry.timer ??= setInterval(() => {
        const revision = routeRevision();
        if (entry.routeRevision !== revision) {
          entry.routeRevision = revision;
          notify(entry);
        }
        if (hasCatalogTarget(scope)) {
          const { native, pages } = entry.parts;
          if (native.sample?.value.bridgeCatalogError && due(native))
            void refresh(entry, native, reads.native);
          // Poll without marking Pages pending. Dispatch re-admits the Page when pressed.
          if (options.pages && due(pages)) void refresh(entry, pages, reads.pages);
          void commands(entry, false, false);
        }
      }, HELD_REFRESH_MS);
      entry.timer.unref();
      return () => {
        if (!entry.readers.delete(token) || entry.readers.size) return;
        clearInterval(entry.timer);
        entry.timer = undefined;
        scheduleTrim();
      };
    },
    search: (scope, mode, revalidate = false) =>
      use(scope, async (entry) => {
        if (mode === "revit") {
          await commands(entry, revalidate, revalidate);
          const revit = ribbonRows(entry);
          return {
            capabilities: [...(revit?.rows ?? [])],
            sources: {
              "Revit commands":
                revit?.status ?? unknown("The Revit command source is unavailable."),
            },
            diagnostics: [],
          };
        }
        void readParts(entry);
        const [pointer] = await Promise.all([pagePointer(scope), commands(entry, false, false)]);
        return currentRows(entry, pointer);
      }),
    revitCommandIcon: (hash) => {
      for (const { parts } of entries.values()) {
        const png = parts.revit.sample?.value.icons?.get(hash);
        if (png) return png;
      }
      return null;
    },
    read: (scope = {}, revalidateRevit = false) =>
      use(scope, async (entry) => {
        const [recent] = await Promise.all([
          recents(),
          commands(entry, revalidateRevit),
          readParts(entry),
        ]);
        const scoped = currentRows(entry, await pagePointer(scope));
        return {
          ...scoped,
          at: new Date().toISOString(),
          machine: discoveryMachine(options.machine()),
          recents: recent.recents,
          sources: { ...scoped.sources, recents: recent.status },
        };
      }),
  };
}

// Recents change when a person opens a file in Revit: minutes, not seconds.
const RECENTS_TTL_MS = 5 * 60_000;
// The catalog waits this long for them, then answers without; the read finishes for the next one.
const RECENTS_BUDGET_MS = 2_000;
// The host relays `pe-revit doc list --recent` (about 1 s; it reads each file's saved year).
const RECENTS_READ_MS = 65_000;

type Recents = { recents: CapabilityRecent[]; status: CapabilitySourceStatus };

/** Revit's recent documents through the host's own SDK reading. A failure is a `sources` entry. */
function recentsSource(base: string): () => Promise<Recents> {
  let entry: { until: number; answer: Promise<Recents> } | undefined;
  return () => {
    if (!entry || Date.now() > entry.until) {
      const answer: Promise<Recents> = fetchRecents(base).then(
        (recents) => ({ recents, status: ready }),
        (error) => {
          if (entry?.answer === answer) entry.until = Date.now() + RECENTS_RETRY_MS;
          return { recents: [], status: unknown(`did not answer: ${message(error)}`) };
        },
      );
      entry = { until: Date.now() + RECENTS_TTL_MS, answer };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<Recents>((resolve) => {
      timer = setTimeout(
        () =>
          resolve({ recents: [], status: unknown(`still reading after ${RECENTS_BUDGET_MS} ms`) }),
        RECENTS_BUDGET_MS,
      );
    });
    return Promise.race([entry.answer, late]).finally(() => clearTimeout(timer));
  };
}

async function fetchRecents(base: string): Promise<CapabilityRecent[]> {
  const response = await fetch(`${base}/instances/readings?read=recents`, {
    signal: AbortSignal.timeout(RECENTS_READ_MS),
  });
  if (!response.ok) throw new Error(`GET ${base}/instances/readings answered ${response.status}`);
  // The SDK envelope; `result.recents` is absent when no Revit year has a recent list.
  const envelope = (await response.json()) as { result?: { recents?: unknown } };
  return z.array(capabilityRecentSchema).parse(envelope.result?.recents ?? []);
}

async function fetchOps(base: string, scope: HostSessionScope) {
  const headers: Record<string, string> = {};
  if (scope.bridgeSessionId) headers[HOST_RPC_BRIDGE_SESSION_HEADER] = scope.bridgeSessionId;
  if (scope.documentKey)
    headers[HOST_RPC_DOCUMENT_KEY_HEADER] = encodeURIComponent(scope.documentKey);
  if (scope.session) headers[HOST_RPC_SDK_SESSION_HEADER] = JSON.stringify(scope.session);
  const response = await fetch(`${base}/ops`, {
    headers,
    signal: AbortSignal.timeout(NATIVE_CATALOG_BUDGET_MS),
  });
  if (!response.ok) throw new Error(`GET ${base}/ops answered ${response.status}`);
  return (await response.json()) as {
    operations?: OpsCatalogEntry[];
    bridgeSessionId?: string;
    bridgeCatalogError?: string;
  };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
