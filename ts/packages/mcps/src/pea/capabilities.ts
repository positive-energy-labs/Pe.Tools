import { hostOpCatalog } from "@pe/host-contracts/catalog";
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
  type RouteStateSpec,
  type AdmittedView,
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
  admittedRoutes?: () => readonly AdmittedView[];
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

export interface CapabilityCatalogSource {
  read(scope?: HostSessionScope, revalidateRevit?: boolean): Promise<CapabilityCatalog>;
  search(
    scope: HostSessionScope,
    mode: "revit" | "actions",
    revalidate?: boolean,
  ): Promise<CapabilitySearch>;
  invalidate(part?: "content" | "native", departed?: string): Promise<void>;
  observe(listener: () => void, scope?: HostSessionScope): () => void;
  commandsChanged(session: string): void;
}

export type CapabilityContent = Pick<
  CapabilitySources,
  "packages" | "skills" | "pages" | "scriptIcons"
> & {
  diagnostics: CapabilityCatalog["diagnostics"];
  sources?: Partial<Pick<CapabilityCatalog["sources"], "packages" | "skills" | "pages">>;
};

type ListedRows = { rows: readonly Capability[]; status: CapabilitySourceStatus };
type NativeRows = {
  operations?: OpsCatalogEntry[];
  bridgeSessionId?: string;
  bridgeCatalogError?: string;
};
type ScopedPages = ListedRows & { pointer: string };
type Parts = { native: NativeRows; content: CapabilityContent; pages: ScopedPages | undefined };
type Part = keyof Parts;
type Entry = {
  projection?: { parts: Partial<Parts>; routes: string; rows: Capability[] };
  routeRevision?: string;
  searchServed?: true;
  scope: HostSessionScope;
  parts: Partial<Parts>;
  readers: Set<() => void>;
  tasks: Map<Part, Promise<void>>;
  dirty: Set<Part>;
  refreshedAt: Map<Part, number>;
  timer?: ReturnType<typeof setInterval>;
};
const ready = { state: "ready" } as const;
const unknown = (reason: string) => ({ state: "unknown", reason }) as const;
const emptyContent: CapabilityContent = { packages: [], skills: [], diagnostics: [] };
const targetRequired = "Select a Revit session and document to discover document capabilities.";
const hasCatalogTarget = (scope: HostSessionScope) =>
  Boolean(scope.documentKey && (scope.bridgeSessionId || scope.session));
const scopeKey = (scope: HostSessionScope) =>
  JSON.stringify([scope.bridgeSessionId, scope.documentKey, scope.documentFence, scope.session]);

/** Cache idle snapshots separately from the lifetime of a flight or a held Reading. */
export function createCapabilityCatalogSource(options: {
  hostBaseUrl: string;
  registrations: readonly RouteRegistration[];
  machine: () => Promise<Machine>;
  content?: () => Promise<CapabilityContent>;
  pageScope?: (scope: HostSessionScope) => Promise<string | null | undefined>;
  pages?: (scope: HostSessionScope, pointer: string) => Promise<ListedRows>;
  revitCommands?: (
    scope: HostSessionScope,
    revalidate: boolean,
    waitForFirst: boolean,
  ) => Promise<ListedRows>;
  admittedRoutes?: CapabilitySources["admittedRoutes"];
}): CapabilityCatalogSource {
  const base = options.hostBaseUrl.replace(/\/$/, "");
  const routes = options.registrations.map((registration) => registration.spec);
  const idle = new Map<string, Entry>();
  const held = new Map<string, Entry>();
  const flights = new Map<string, Entry>();
  const recents = recentsSource(base);
  const routeRevision = (admitted = options.admittedRoutes?.() ?? []) =>
    JSON.stringify(admitted.map(({ work: _work, ...view }) => view));

  function remember(key: string, entry: Entry) {
    idle.delete(key);
    idle.set(key, entry);
    if (idle.size > CATALOG_SCOPES) idle.delete(idle.keys().next().value!);
  }

  function entryFor(scope: HostSessionScope): Entry {
    const key = scopeKey(scope);
    const active = held.get(key);
    if (active) return active;
    const entry: Entry = flights.get(key) ??
      idle.get(key) ?? {
        scope,
        parts: {},
        readers: new Set(),
        tasks: new Map(),
        dirty: new Set(),
        refreshedAt: new Map(),
      };
    remember(key, entry);
    return entry;
  }

  const notify = (entry: Entry) => {
    for (const listener of entry.readers) listener();
  };

  // Re-check project-home admission on every read. A cached project Page must not cross into
  // an ambiguous or departed opening while the slower Page read catches up.
  const pageScope = (scope: HostSessionScope) =>
    hasCatalogTarget(scope) ? options.pageScope?.(scope).catch(() => undefined) : undefined;

  const reads = {
    native: async (scope: HostSessionScope) => {
      if (!hasCatalogTarget(scope)) return { bridgeCatalogError: targetRequired };
      return fetchOps(base, scope).catch((error) => ({
        bridgeCatalogError: `did not answer: ${message(error)}`,
      }));
    },
    content: () =>
      Promise.resolve()
        .then(() => options.content?.() ?? emptyContent)
        .catch((error) => {
          const problem = unknown(message(error));
          return {
            ...emptyContent,
            sources: { packages: problem, skills: problem, pages: problem },
          };
        }),
    pages: async (scope: HostSessionScope): Promise<ScopedPages | undefined> => {
      const pointer = await pageScope(scope);
      if (!pointer || !options.pages) return;
      try {
        return { ...(await options.pages(scope, pointer)), pointer };
      } catch (error) {
        return { pointer, rows: [], status: unknown(message(error)) };
      }
    },
  };

  function refresh<K extends Part>(part: K, entry: Entry): Promise<void> {
    const existing = entry.tasks.get(part);
    if (existing) return existing;
    const key = scopeKey(entry.scope);
    const task = Promise.resolve()
      .then(async () => {
        do {
          entry.dirty.delete(part);
          const next = (await reads[part](entry.scope)) as Parts[K];
          if (entry.dirty.has(part)) continue;
          const previous = entry.parts[part];
          if (
            !Object.hasOwn(entry.parts, part) ||
            JSON.stringify(previous) !== JSON.stringify(next)
          ) {
            const hadAnswer = Object.hasOwn(entry.parts, part);
            entry.parts[part] = next;
            if (hadAnswer || entry.searchServed) notify(entry);
          }
        } while (entry.dirty.has(part));
      })
      .finally(() => {
        entry.refreshedAt.set(part, Date.now());
        entry.tasks.delete(part);
        if (!entry.tasks.size && flights.get(key) === entry) flights.delete(key);
      });
    flights.set(key, entry);
    entry.tasks.set(part, task);
    return task;
  }

  function update(part: Part, entry: Entry) {
    entry.dirty.add(part);
    return refresh(part, entry);
  }

  async function commands(
    scope: HostSessionScope,
    revalidate = false,
    waitForFirst = true,
  ): Promise<ListedRows | undefined> {
    if (!options.revitCommands) return;
    if (!hasCatalogTarget(scope)) return { rows: [], status: unknown(targetRequired) };
    try {
      return await options.revitCommands(scope, revalidate, waitForFirst);
    } catch (error) {
      return { rows: [], status: unknown(message(error)) };
    }
  }

  function readParts(entry: Entry) {
    const cold = (["native", "content", "pages"] as const).flatMap((part) => {
      if (!Object.hasOwn(entry.parts, part)) return [refresh(part, entry)];
      const retry =
        hasCatalogTarget(entry.scope) &&
        (part === "pages" || (part === "native" && entry.parts.native?.bridgeCatalogError));
      if (retry && Date.now() - (entry.refreshedAt.get(part) ?? 0) >= HELD_REFRESH_MS)
        void refresh(part, entry);
      return [];
    });
    return cold.length ? Promise.all(cold) : undefined;
  }

  function scopedRows(entry: Entry, pointer: string | null | undefined, revit?: ListedRows) {
    const { scope } = entry;
    const { native, content = emptyContent } = entry.parts;
    const contentStatus = entry.parts.content ? ready : unknown("Reading contributions.");
    const pages = pointer && entry.parts.pages?.pointer === pointer ? entry.parts.pages : undefined;
    if (pointer && !pages) void refresh("pages", entry);
    const availabilityKnown = native !== undefined && !native.bridgeCatalogError;
    const admitted = options.admittedRoutes?.() ?? [];
    const routeKey = routeRevision(admitted);
    entry.routeRevision = routeKey;
    const previous = entry.projection;
    if (
      !previous ||
      previous.parts.native !== native ||
      previous.parts.content !== content ||
      previous.parts.pages !== pages ||
      previous.routes !== routeKey
    ) {
      entry.projection = {
        parts: { native, content, pages },
        routes: routeKey,
        rows: buildCapabilities({
          ...content,
          pages: pages?.rows ?? content.pages,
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
        pages:
          pages?.status ??
          (pointer
            ? unknown("Reading Pages for this project.")
            : (content.sources?.pages ?? contentStatus)),
        ...(revit ? { "Revit commands": revit.status } : {}),
      },
      diagnostics: content.diagnostics,
      capabilities: [
        ...entry.projection!.rows,
        ...podCapabilities(),
        ...(revit?.rows ?? []),
      ].filter(
        (row) => hasCatalogTarget(scope) || row.needs === "nothing" || row.needs === "session",
      ),
    };
  }

  return {
    invalidate: async (part, departed) => {
      const entries = new Set([...idle.values(), ...flights.values(), ...held.values()]);
      await Promise.all(
        [...entries].flatMap((entry) => {
          const tasks = [];
          if (!part || part === "native") {
            if (
              departed &&
              (entry.scope.bridgeSessionId === departed ||
                entry.parts.native?.bridgeSessionId === departed)
            ) {
              entry.parts.native = {
                bridgeCatalogError: "The Revit bridge attachment disconnected.",
              };
              notify(entry);
            }
            tasks.push(update("native", entry));
          }
          if (!part || part === "content")
            tasks.push(update("content", entry), update("pages", entry));
          return tasks;
        }),
      );
    },
    observe: (listener, scope = {}) => {
      const key = scopeKey(scope);
      const entry = entryFor(scope);
      idle.delete(key);
      held.set(key, entry);
      entry.readers.add(listener);
      if (entry.readers.size === 1) void commands(scope, false, false);
      // A held scope can recover without a new HTTP request or a bridge reconnect event.
      entry.timer ??= setInterval(() => {
        const revision = routeRevision();
        if (entry.routeRevision !== revision) {
          entry.routeRevision = revision;
          notify(entry);
        }
        if (hasCatalogTarget(scope)) {
          if (entry.parts.native?.bridgeCatalogError) void refresh("native", entry);
          void refresh("pages", entry);
          void commands(scope);
        }
      }, HELD_REFRESH_MS);
      entry.timer.unref();
      return () => {
        entry.readers.delete(listener);
        if (entry.readers.size) return;
        clearInterval(entry.timer);
        entry.timer = undefined;
        held.delete(key);
        remember(key, entry);
      };
    },
    search: async (scope, mode, revalidate = false) => {
      if (mode === "revit") {
        const revit = await commands(scope, revalidate, revalidate);
        return {
          capabilities: [...(revit?.rows ?? [])],
          sources: {
            "Revit commands": revit?.status ?? unknown("The Revit command source is unavailable."),
          },
          diagnostics: [],
        };
      }
      const entry = entryFor(scope);
      void readParts(entry);
      const [pointer, revit] = await Promise.all([pageScope(scope), commands(scope, false, false)]);
      entry.searchServed = true;
      return scopedRows(entry, pointer, revit);
    },
    commandsChanged: (session) => {
      for (const entry of held.values())
        if (!entry.scope.bridgeSessionId || entry.scope.bridgeSessionId === session) notify(entry);
    },
    read: async (scope = {}, revalidateRevit = false) => {
      const entry = entryFor(scope);
      const [recent, machine, revit, pointer] = await Promise.all([
        recents(),
        options.machine(),
        commands(scope, revalidateRevit),
        pageScope(scope),
        readParts(entry),
      ]);
      const scoped = scopedRows(entry, pointer, revit);
      return {
        ...scoped,
        at: new Date().toISOString(),
        machine: discoveryMachine(machine),
        recents: recent.recents,
        sources: { ...scoped.sources, recents: recent.status },
      };
    },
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
