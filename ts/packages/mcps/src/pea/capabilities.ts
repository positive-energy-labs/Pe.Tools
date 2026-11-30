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
// ponytail: scopes are few (the toolbar's, Pea's, a Page's document); the oldest goes past this bound.
const CATALOG_SCOPES = 8;

export interface CapabilityCatalogSource {
  /** The catalog for an SDK selection or an exact private attachment. */
  read(scope?: HostSessionScope, revalidateRevit?: boolean): Promise<CapabilityCatalog>;
  /**
   * A change signal: a Revit session connected or left, or Pods or skills changed. Every cached
   * list keeps serving while one refresh per scope runs in the background. Settles when every
   * refresh has landed or failed (a failure is logged and the last list stays served).
   */
  invalidate(): Promise<void>;
  /** Called when a refresh lands with a list that differs from the one it replaces. */
  observe(listener: () => void): () => void;
}

export type CapabilityContent = Pick<
  CapabilitySources,
  "packages" | "skills" | "pages" | "scriptIcons"
> & {
  diagnostics: CapabilityCatalog["diagnostics"];
  /** What each source reports, one entry per problem; absent or empty reads "ok". */
  sourceDiagnostics?: { packages: string[]; skills: string[] };
};

type ScopedCatalog = Omit<CapabilityCatalog, "machine">;
type ScopedEntry = {
  scope: HostSessionScope;
  catalog?: ScopedCatalog;
  /** A change signal arrived since the last refresh began. */
  stale: boolean;
  refresh?: Promise<ScopedCatalog>;
};
/** What a reader sees change; the read's own clock (`at`) is not part of it. */
const listedContent = ({ at: _at, ...catalog }: ScopedCatalog) => JSON.stringify(catalog);

/**
 * Native metadata is scoped; every scope shares the same admitted content snapshot. Each scope's
 * list is stale-while-revalidate: only a scope with no list yet waits for a read (owner ruling,
 * toolbar-20261130: the list barely churns, so show the last one and update it in place).
 */
export function createCapabilityCatalogSource(options: {
  hostBaseUrl: string;
  registrations: readonly RouteRegistration[];
  machine: () => Promise<Machine>;
  content?: () => Promise<CapabilityContent>;
  /** Scratch Pages read fresh on every catalog read, whatever the cached snapshot holds. */
  pages?: (scope: HostSessionScope) => Promise<readonly Capability[]>;
  revitCommands?: (
    scope: HostSessionScope,
    revalidate: boolean,
  ) => Promise<{ rows: readonly Capability[]; status: string }>;
  admittedRoutes?: CapabilitySources["admittedRoutes"];
}): CapabilityCatalogSource {
  const base = options.hostBaseUrl.replace(/\/$/, "");
  const routes = options.registrations.map((registration) => registration.spec);
  const cache = new Map<string, ScopedEntry>();
  const listeners = new Set<() => void>();
  const recents = recentsSource(base);
  // One refresh per scope; a signal during it runs one more before the list is published.
  const refresh = (key: string, entry: ScopedEntry) =>
    (entry.refresh ??= (async () => {
      try {
        let next: ScopedCatalog;
        do {
          entry.stale = false;
          next = await readScoped(entry.scope);
        } while (entry.stale);
        const changed = entry.catalog && listedContent(entry.catalog) !== listedContent(next);
        entry.catalog = next;
        // No signal says when a source that did not answer recovers: the next read retries it.
        entry.stale = Object.values(next.sources).some(
          (status) =>
            status.startsWith("did not answer") || status.startsWith("bridge catalog unavailable"),
        );
        if (changed && cache.get(key) === entry) for (const listener of listeners) listener();
        return next;
      } catch (error) {
        entry.stale = true;
        if (!entry.catalog) cache.delete(key);
        throw error;
      } finally {
        entry.refresh = undefined;
      }
    })());
  const revalidate = (key: string, entry: ScopedEntry) =>
    refresh(key, entry).then(
      () => {},
      (error) => console.error("capabilities: refresh failed; serving the last list", error),
    );
  return {
    invalidate: async () => {
      await Promise.all(
        [...cache].map(([key, entry]) => {
          entry.stale = true;
          return revalidate(key, entry);
        }),
      );
    },
    observe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    // Recents are the machine's, not the scope's: one source, its own cache and budget.
    read: async (scope = {}, revalidateRevit = false) => {
      const [scoped, recent, machine, pages, revit] = await Promise.all([
        cached(scope),
        recents(),
        options.machine(),
        options.pages?.(scope).catch((error) => {
          console.error("capabilities: asynchronous operation failed", error);
          return undefined;
        }),
        options
          .revitCommands?.(scope, revalidateRevit)
          .catch((error) => ({ rows: [], status: message(error) })),
      ]);
      const catalog = pages
        ? {
            ...scoped,
            capabilities: [...scoped.capabilities.filter((row) => row.kind !== "page"), ...pages],
          }
        : scoped;
      return {
        ...catalog,
        capabilities: [
          ...catalog.capabilities.filter(
            (row) => !podCapabilities().some((pod) => pod.key === row.key),
          ),
          ...podCapabilities(),
          ...(revit?.rows ?? []),
        ],
        machine: discoveryMachine(machine),
        recents: recent.recents,
        sources: {
          ...catalog.sources,
          recents: recent.status,
          ...(revit ? { "Revit commands": revit.status } : {}),
        },
      };
    },
  };

  function cached(scope: HostSessionScope): Promise<ScopedCatalog> {
    // Live registrations key the cache, so a trusted, replaced or withdrawn route is never served stale.
    const key = JSON.stringify([
      scope,
      (options.admittedRoutes?.() ?? []).map(({ work: _work, ...view }) => view),
    ]);
    let entry = cache.get(key);
    if (!entry) {
      cache.set(key, (entry = { scope, stale: true }));
      if (cache.size > CATALOG_SCOPES) cache.delete(cache.keys().next().value!);
    }
    if (!entry.catalog) return refresh(key, entry);
    if (entry.stale) void revalidate(key, entry);
    return Promise.resolve(entry.catalog);
  }

  async function readScoped(scope: HostSessionScope): Promise<ScopedCatalog> {
    const sources: Record<string, string> = { "route registry": "ok", skills: "ok" };
    const [ops, admitted] = await Promise.allSettled([
      fetchOps(base, scope),
      options.content?.() ??
        Promise.resolve<CapabilityContent>({ packages: [], skills: [], diagnostics: [] }),
    ]);
    const opsValue =
      ops.status === "fulfilled"
        ? ops.value
        : { operations: [...tsOnlyOperationCatalog] as OpsCatalogEntry[] };
    sources.catalog =
      ops.status === "rejected"
        ? `did not answer: ${message(ops.reason)}`
        : opsValue.bridgeCatalogError
          ? `bridge catalog unavailable: ${opsValue.bridgeCatalogError}`
          : "ok";
    for (const source of ["packages", "skills"] as const)
      sources[source] =
        admitted.status === "rejected"
          ? `did not answer: ${message(admitted.reason)}`
          : admitted.value.sourceDiagnostics?.[source].join("; ") || "ok";
    const availabilityKnown = ops.status === "fulfilled" && !opsValue.bridgeCatalogError;
    return {
      at: new Date().toISOString(),
      bridgeSessionId: opsValue.bridgeSessionId,
      sources,
      diagnostics: admitted.status === "fulfilled" ? admitted.value.diagnostics : [],
      capabilities: buildCapabilities({
        // A refused bridge catalog names no live operation: /ops then lists the generated
        // vocabulary for discovery, which says nothing about this session's availability.
        ops: availabilityKnown ? (opsValue.operations ?? []) : [],
        availabilityKnown,
        routes,
        admittedRoutes: options.admittedRoutes,
        ...(admitted.status === "fulfilled" ? admitted.value : { packages: [], skills: [] }),
      }),
    };
  }
}

// Recents change when a person opens a file in Revit: minutes, not seconds.
const RECENTS_TTL_MS = 5 * 60_000;
// The catalog waits this long for them, then answers without; the read finishes for the next one.
const RECENTS_BUDGET_MS = 2_000;
// The host relays `pe-revit doc list --recent` (about 1 s; it reads each file's saved year).
const RECENTS_READ_MS = 65_000;

type Recents = { recents: CapabilityRecent[]; status: string };

/** Revit's recent documents through the host's own SDK reading. A failure is a `sources` entry. */
function recentsSource(base: string): () => Promise<Recents> {
  let entry: { until: number; answer: Promise<Recents> } | undefined;
  return () => {
    if (!entry || Date.now() > entry.until) {
      const answer: Promise<Recents> = fetchRecents(base).then(
        (recents) => ({ recents, status: "ok" }),
        (error) => {
          if (entry?.answer === answer) entry.until = Date.now() + RECENTS_RETRY_MS;
          return { recents: [], status: `did not answer: ${message(error)}` };
        },
      );
      entry = { until: Date.now() + RECENTS_TTL_MS, answer };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<Recents>((resolve) => {
      timer = setTimeout(
        () => resolve({ recents: [], status: `still reading after ${RECENTS_BUDGET_MS} ms` }),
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
