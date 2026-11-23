import type { BridgeSessionListEntry } from "@pe/host-contracts/operation-types";
import {
  type DocumentRequest,
  type Machine,
  type ExecutionTarget,
  type Reading,
} from "@pe/agent-contracts";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import {
  readingAtom,
  inventoryOf,
  previousOf,
  targetInventory,
  retainTargetInventory,
} from "#/host/resource-state";
import { appAtomRegistry, useOwned } from "./owner";

import {
  Activity,
  Suspense,
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from "react";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { z } from "zod";
import {
  canonicalPlace,
  placeCarry,
  routeAddress,
  routeAt,
  routeOf,
  routeViewOpenedSchema,
  THREAD_TABS_MAX,
  type Carry,
  type LinkPage,
  type RouteKey,
  type RouteViewOpenIntent,
  type ThreadTab,
} from "@pe/agent-contracts";
import { focusQuiet } from "@pe/kit/lib/utils";
import { PaneErrorBoundary, PaneLoading } from "@pe/kit/lang/pane";
import {
  RouteActivity,
  RouteVisibility,
  useRouteActivity,
  type RouteActivityScope,
} from "@pe/web-kernel/route/activity";
import { subjectState, useSubjects } from "@pe/web-kernel/shell/subject";
import { fixtureName } from "@pe/web-kernel/shell/fixture-name";
import { useEnvironmentAccess } from "#/host/environment-state";
import { peClient } from "#/host/pe-client";
import { peReadings, shellReadings, useHostEvents } from "#/host/resource-stream";
import { useSurfaceHost } from "#/navigation/surface-host";
import { publicRoutes } from "#/route/route-discovery";
import { parseTarget } from "#/route/target-codec";
import {
  commitAddress,
  currentLocation,
  rawQuery,
  restorableTabSearch,
  restorePageSearch,
} from "#/route/url";
import { type ClosedWork, type Resumed } from "#/workbench/thread-work";
import { AdmissionScope } from "./admission-port";
import {
  createShellKernel,
  readShellTarget,
  readDraftTarget,
  readSoleTarget,
  type PlacePublication,
  type RouteHandle,
  type ShellFrame,
} from "./kernel";
import { useRouteViewBridge } from "#/route/view-bridge";
import { reachedRouterEntry, routerEntryToken } from "./router-entry-history";
import { admittedRouterAddress, type AdmittedAddressPort } from "./typed-address";

type Kernel = ReturnType<typeof createShellKernel>;
type KernelScope = Kernel & { snapshot: ShellFrame; view: ReturnType<Kernel["frame"]["view"]> };
const KernelContext = createContext<KernelScope | null>(null);
const threadIds = z.object({ heads: z.array(z.object({ id: z.string() })) });

function knowsThread(frame: ShellFrame | undefined, thread: string) {
  const threads = frame?.cut?.Threads.outcome;
  return (
    threads?.kind === "success" &&
    threadIds.safeParse(threads.value).data?.heads.some(({ id }) => id === thread) === true
  );
}

export function useKernelFrame() {
  const scope = useContext(KernelContext);
  return scope ? { frame: scope.frame, snapshot: scope.snapshot, view: scope.view } : null;
}

/** The frame reads the same target projection as a detached drawing, with its version fence. */
export function useTargetReader() {
  const shell = useKernelFrame();
  return {
    target: (input: Parameters<typeof readShellTarget>[0]) =>
      shell ? shell.frame.target(shell.view, input) : readShellTarget(input),
    draftTarget: (pin: string | undefined, machine: Parameters<typeof readDraftTarget>[1]) =>
      shell ? shell.frame.draftTarget(shell.view, pin, machine) : readDraftTarget(pin, machine),
  };
}

export function useKernelRouteTarget(
  manifest: { readonly needs?: "session" | "document" | "project" | "family" },
  registry: AtomRegistry.AtomRegistry,
  seed: { target?: ExecutionTarget } | undefined,
  target: string | null,
) {
  const inventory = useMemo(
    () =>
      seed
        ? null
        : readingAtom<{ sessions: BridgeSessionListEntry[] }>({ kind: "inventory" }, peReadings),
    [seed],
  );
  const inventoryResult: Reading<{ sessions: BridgeSessionListEntry[] }> = useOwned(
    registry,
    inventory,
  ) ?? { state: "absent" };
  const machineAtom = useMemo(
    () => (seed || target ? null : readingAtom<Machine>({ kind: "machine" }, peReadings)),
    [seed, target],
  );
  const machineResult = useOwned(registry, machineAtom);
  const lastInventory = useRef<ReturnType<typeof targetInventory>>({ kind: "checking" });
  const inventoryView = retainTargetInventory(
    targetInventory(inventoryResult),
    lastInventory.current,
  );
  lastInventory.current = inventoryView;
  const lastSole = useRef<DocumentRequest | null>(null);
  const held = readSoleTarget(
    machineResult ? (previousOf(machineResult) ?? null) : null,
    lastSole.current,
    inventoryView,
  );
  const sole = target || seed ? null : held.request;
  lastSole.current = sole;
  // With no pin and more than one document open, no census can make one of them the sole
  // document: the person must choose, so nothing is pending.
  const several =
    !target &&
    !sole &&
    inventoryView.kind === "ready" &&
    Object.values(inventoryView.sessions).reduce(
      (count, session) => count + (session.kind === "ready" ? session.values.length : 0),
      0,
    ) > 1;
  const busy =
    !seed &&
    !several &&
    (inventoryResult.state !== "ready" ||
      (!target && (held.busy || machineResult?.state !== "ready")));
  const chosen = parseTarget(target);
  const { target: readTarget } = useTargetReader();
  const resolution = readTarget({
    needs: manifest.needs,
    seed,
    key: chosen,
    sole,
    inventory: inventoryView,
  });

  const docs = inventoryOf(previousOf(inventoryResult)?.sessions ?? []).flatMap(
    (session) => session.openDocuments ?? [],
  );
  const titleByKey = useRef(new Map<string, string>());
  for (const doc of docs) if (doc.key) titleByKey.current.set(doc.key, doc.title);
  const title = chosen ? (titleByKey.current.get(chosen) ?? null) : null;
  const bindingLost =
    chosen && resolution.kind === "choose" && resolution.reason === "document-closed"
      ? { title, sentence: `The document this page names is closed${title ? ` (${title})` : ""}.` }
      : null;
  const resolved =
    resolution.kind === "resolved" && resolution.target.kind === "document"
      ? resolution.target
      : null;
  const documentKey = chosen ?? resolved?.key ?? null;
  const documentTitle = documentKey ? (titleByKey.current.get(documentKey) ?? null) : null;
  return { busy, several, resolution, bindingLost, documentKey, documentTitle };
}

function useKernel() {
  const kernel = useContext(KernelContext);
  if (!kernel) throw Error("Shell kernel is outside the root");
  return kernel;
}

export function ShellKernelRoot({
  children,
  readings = shellReadings(),
  savePlaces = saveHostPlaces,
}: {
  children: ReactNode;
  readings?: ReturnType<typeof shellReadings>;
  savePlaces?: Parameters<typeof createShellKernel>[0]["savePlaces"];
}) {
  const router = useRouter();
  const [kernel] = useState(() =>
    createShellKernel({
      savePlaces,
      saveFields:
        savePlaces === saveHostPlaces ? (body) => peClient.call("places.put", { body }) : undefined,
    }),
  );
  useLayoutEffect(() => {
    try {
      kernel.root.focus(sessionStorage.getItem("pe.place.focus"));
    } catch {
      /* Window storage is optional. */
    }
    return readings.subscribe(kernel.root.offer);
  }, [kernel, readings]);
  useLayoutEffect(() => {
    const reach = () => {
      const entry = reachedRouterEntry(router.history.location.state);
      if (entry) kernel.root.reach(entry.id);
    };
    reach();
    return router.history.subscribe(reach);
  }, [kernel, router]);
  const view = useSyncExternalStore(kernel.frame.subscribe, kernel.frame.view, kernel.frame.view);
  const snapshot = kernel.frame.read(view);
  if (!snapshot) throw Error("The shell did not mint its initial frame");
  return <KernelContext value={{ ...kernel, view, snapshot }}>{children}</KernelContext>;
}

/** Bind an unretained route to the same root as the dock. Retained routes already carry a lease. */
export function useRouteAddress(key: string, source: AdmittedAddressPort) {
  const root = useContext(KernelContext)?.root;
  const suppliedLease = useContext(AdmissionScope);
  const inherited = source.ownLease ? null : suppliedLease;
  const router = useRouter();
  const scope = useRouteActivity();
  const visible = useContext(RouteVisibility);
  const shown = useRef(visible);
  shown.current = visible;
  const lifetime = useMemo(() => ({ active: true }), [inherited, root, key, source]);
  const lease = useMemo(
    () =>
      inherited || !root
        ? null
        : root.attach(
            key,
            {
              // The hosted entry drives admission while the containing router entry grants custody.
              entry: () =>
                source.ownLease
                  ? routerEntryToken(router.history.location.state).id
                  : source.historyEntry().token,
              current: () => lifetime.active && shown.current,
              localHistory: source.ownLease ? source : undefined,
            },
            () => key,
          ),
    [inherited, root, key, source, router, lifetime],
  );
  const admission = inherited ?? lease ?? undefined;
  useInsertionEffect(
    () => () => {
      lifetime.active = false;
      if (lease) setTimeout(() => root?.retire(lease), 0);
    },
    [root, lease, lifetime],
  );
  const address = useMemo(() => {
    const current = () => lifetime.active && shown.current && (admission?.current() ?? true);
    let captured = scope
      ? new URLSearchParams(
          Object.entries(scope.search).filter(
            (row): row is [string, string] => typeof row[1] === "string",
          ),
        )
      : source.read();
    let revision = 0;
    const listeners = new Set<Parameters<AdmittedAddressPort["subscribe"]>[0]>();
    let stop: (() => void) | undefined;
    return {
      ...source,
      current,
      read() {
        if (current()) captured = source.read();
        return new URLSearchParams(captured);
      },
      write(search, history, picker?: boolean) {
        if (!current()) return;
        revision++;
        source.write(search, history, picker);
      },
      subscribe(listener) {
        listeners.add(listener);
        stop ??= source.subscribe((traversed) => {
          if (current()) {
            revision++;
            captured = source.read();
            for (const notify of listeners) notify(traversed);
          }
        });
        return () => {
          listeners.delete(listener);
          if (listeners.size) return;
          stop?.();
          stop = undefined;
        };
      },
      revision: () => revision,
    } satisfies AdmittedAddressPort & { current(): boolean };
  }, [source, scope, admission, lifetime]);
  return { address, admission, visible };
}

const saveHostPlaces: Parameters<typeof createShellKernel>[0]["savePlaces"] = (places, basis) =>
  peClient.call("places.put", { body: { kind: "replace-tabs", reads: { Places: basis }, places } });

function remembered(snapshot: ShellFrame, pathname: string) {
  const matches = snapshot.places.filter(
    (tab) => new URL(tab.link, "http://tab.invalid").pathname === pathname,
  );
  const tab = matches.find(({ id }) => id === snapshot.focus) ?? matches.at(-1);
  return tab ? params(tab.link) : undefined;
}

/** Restore only an unclaimed entry, before device and tool admission. */
export function RestoreShellPage() {
  const { snapshot } = useKernel();
  const router = useRouter();
  const at = useRouterState({ select: (state) => state.location });
  const raw = rawQuery(router);
  const memory =
    "__pePageMove" in at.state || "__peRouteTab" in at.state
      ? undefined
      : restorableTabSearch(at.pathname, raw, remembered(snapshot, at.pathname));
  const missing = Object.entries(memory ?? {}).filter(([key]) => !raw.has(key));
  useEffect(() => {
    if (!missing.length) return;
    const query = rawQuery(router);
    for (const [key, value] of missing) query.set(key, String(value));
    void commitAddress(router, at.pathname, query, { replace: true, ignoreBlocker: true });
  }, [missing.length > 0, at.href]);
  return null;
}

const NavigationContext = createContext<ReturnType<typeof useNavigationInput> | null>(null);
export function ShellNavigation({ children }: { children: ReactNode }) {
  const navigation = useNavigationInput();
  return (
    <NavigationContext value={navigation}>
      {children}
      <PublishedPlaces />
    </NavigationContext>
  );
}
export function useShellNavigation() {
  return useContext(NavigationContext);
}

const PublicationScope = createContext<RouteHandle["publish"] | null>(null);

export function PlaceView({ view }: { view: PlacePublication }) {
  const publish = useContext(PublicationScope);
  useLayoutEffect(() => {
    publish?.(view);
  }, [publish, view]);
  return publish ? null : <PublishedPlace view={view} />;
}

function PublishedPlace({ view }: { view: PlacePublication }) {
  useRouteViewBridge(view);
  return null;
}

function PublishedPlaces() {
  const { root } = useKernel();
  const entries = useSyncExternalStore(
    root.publications.subscribe,
    root.publications.read,
    root.publications.read,
  );
  return entries.map(({ id, view, current }) => (
    <PublishedPlace key={id} view={{ ...view, thread: undefined, visible: current() }} />
  ));
}

const PLACE_LIMIT = `This machine keeps ${THREAD_TABS_MAX} Places; close one first.`;

/** Only registered shareable fields and an explicit target/work survive in a Place. */
function place(route: RouteKey, search: Record<string, unknown>, local: boolean) {
  const { page, carry } = routeAddress(route).read(search);
  const link = routeAddress(route).link(page, { target: carry.target, work: carry.work });
  // A `?fixture=` seed rides its fixture Place.
  const seed = fixtureName(search);
  return local && seed !== null
    ? `${link}${link.includes("?") ? "&" : "?"}fixture=${encodeURIComponent(seed)}`
    : link;
}

const params = (link: string) =>
  Object.fromEntries(new URL(link, "http://tab.invalid").searchParams);

// Registration is read live; retired Places remain evidence but cannot be selected.
const canonical = (route: string, link: string) =>
  canonicalPlace(route, link, publicRoutes.declaration(route)?.address);
const admitted = (route: string) => publicRoutes.declaration(route) !== null;
function unowned(route: string, raw: string, search: Record<string, unknown>, local: boolean) {
  const builtin = routeOf(route);
  if (builtin && !admitted(route)) return place(builtin, search, local);
  const query = new URLSearchParams(raw);
  query.delete("thread");
  query.delete("shell");
  const path = publicRoutes.declaration(route)?.address;
  return path ? `${path}${query.size ? `?${query}` : ""}` : null;
}

/** A matched Place keeps its Page and id and takes the resume's stable binding. */
function rebased(tab: ThreadTab, url: string | null): string {
  if (!url) return tab.link;
  const target = placeCarry(tab.route, url).target;
  const query = new URL(tab.link, "http://tab.invalid");
  if (target === undefined) query.searchParams.delete("target");
  else query.searchParams.set("target", target);
  return `${query.pathname}${query.search}`;
}

/** Reuse only an exact target/work binding; published Pages also bind their page id. */
const bindingOf = (route: string, link: string) => {
  const { target, work } = placeCarry(route, link);
  const page = route === "bind" ? routeAddress("bind").read(params(link)).page.page : null;
  return JSON.stringify([target ?? null, work ?? null, page]);
};

/** Reuse a Place only when it owns the same Work key. */
function holdsWork(tab: ThreadTab, route: string, resumed: Resumed): boolean {
  const key = resumed.key;
  if (tab.route !== route || !key) return false;
  const { target, work } = placeCarry(tab.route, tab.link);
  if (key.binding === "workspace") return work === key.work;
  return work === undefined && parseTarget(target) === key.target;
}

/** The route a tab holds at `pathname`: any but Pea's own page. */
const tabRouteAt = (pathname: string) => {
  if (pathname === routeAddress("chat").path) return null;
  const route = publicRoutes.byAddress(pathname)?.manifest.key ?? routeAt(pathname);
  return route === "chat" ? null : route;
};

const tabHistory = z.object({
  __peRouteTab: z.object({ id: z.string(), route: z.string() }).optional(),
  /** The explicit Pea open this Place answers; page-local, never in the URL or a Place link. */
  __peViewOpenCommandId: z.string().optional(),
});
const historyOf = (state: unknown) => tabHistory.safeParse(state).data ?? {};

/** The host's Places and this window's moves; the selected `?thread` rides along unchanged. */
function useNavigationInput() {
  const shell = useKernel();
  const { root, snapshot, frame } = shell;
  const { remote } = useEnvironmentAccess();
  const promoted = useRef<string | null>(null);
  const [closedWork, setClosedWork] = useState<
    (ClosedWork & { thread: string; reason: string | null; place: string }) | null
  >(null);
  const read = () => frame.read(frame.view())?.places ?? [];
  const focus = (id: string | null) => {
    root.focus(id);
    try {
      if (id) sessionStorage.setItem("pe.place.focus", id);
      else sessionStorage.removeItem("pe.place.focus");
    } catch {
      /* The address remains authoritative. */
    }
  };
  useSyncExternalStore(publicRoutes.subscribe, publicRoutes.revision, publicRoutes.revision);
  const router = useRouter();
  const surface = useSurfaceHost().surface;
  const location = useRouterState({ select: (state) => state.location });
  const thread = location.search.thread ?? "";
  const route = tabRouteAt(location.pathname);
  useLayoutEffect(() => root.docked(route !== null), [root, route]);
  const carry = placeCarry(route ?? "chat", `${location.pathname}?${rawQuery(router)}`);
  // The frame reads the document this window works on as a route does: the pin, else the sole one.
  const targeted = useKernelRouteTarget(
    { needs: "document" },
    appAtomRegistry,
    undefined,
    carry.target ?? null,
  );
  useSubjects();
  const explicit = new Set(new URLSearchParams(location.searchStr).keys());
  const search =
    restorePageSearch(
      "__pePageMove" in location.state || "__peRouteTab" in location.state
        ? undefined
        : restorableTabSearch(
            location.pathname,
            rawQuery(router),
            remembered(snapshot, location.pathname),
          ),
      Object.fromEntries(Object.entries(location.search).filter(([key]) => explicit.has(key))),
    ) ?? {};
  // Admitted codecs consume raw history text; router JSON parsing is not their decoder.
  const subject = subjectState(route ?? "", Object.fromEntries(rawQuery(router)));
  const link =
    subject.link ?? (route ? unowned(route, String(rawQuery(router)), search, !remote) : null);
  const restoring = Object.keys(search).some((key) => !(key in location.search));
  const { places: tabs, ready, error } = snapshot;
  const [failure, setFailure] = useState<string | null>(null);
  const fail = (error: unknown) =>
    setFailure(error instanceof Error ? error.message : String(error));
  const commit = async (next: ThreadTab[]) => {
    await root.replacePlaces(next);
    if (next.length < THREAD_TABS_MAX)
      setFailure((prior) => (prior === PLACE_LIMIT ? null : prior));
    return next;
  };
  const put = (id: string, tabRoute: string, tabLink: string) => {
    const checked = canonical(tabRoute, tabLink);
    if (!checked.ok) throw Error(checked.error);
    const prior = read();
    const existing = prior.find((tab) => tab.id === id);
    if (existing?.route === tabRoute && existing.link === checked.link)
      return Promise.resolve(prior);
    if (!existing && prior.length >= THREAD_TABS_MAX) throw Error(PLACE_LIMIT);
    const next = { id, route: tabRoute, link: checked.link, at: new Date().toISOString() };
    return commit(existing ? prior.map((tab) => (tab.id === id ? next : tab)) : [...prior, next]);
  };

  const tagged = historyOf(location.state).__peRouteTab;
  const active =
    route && link
      ? {
          id:
            // An explicit history tag, else the exact canonical link, else the focused Place only
            // when its binding is the URL's. A pasted URL never overwrites another Work's Place.
            (tagged?.route === route && tabs.some((tab) => tab.id === tagged.id)
              ? tagged.id
              : null) ??
            tabs.find((tab) => tab.route === route && tab.link === link)?.id ??
            tabs.find(
              (tab) =>
                tab.id === snapshot.focus &&
                tab.route === route &&
                bindingOf(route, tab.link) === bindingOf(route, link),
            )?.id ??
            // A deep link arriving from another Place reuses this
            // route's Place with the same binding; minting one drew a duplicate tab (Manual D).
            tabs.find(
              (tab) => tab.route === route && bindingOf(route, tab.link) === bindingOf(route, link),
            )?.id ??
            null,
          route,
          link,
        }
      : null;

  // The visible tool is a Place: record its current link and tag history with its id.
  useEffect(() => {
    if (!active || restoring || !ready) return;
    // An address can name a saved Work even while there is no live subject roster.
    if (!canonical(active.route, active.link).ok) return;
    void (async () => {
      // Enrollment is idempotent: a repeat run (StrictMode, or a re-render before the history tag
      // lands) reuses the record the first run stored for this exact link instead of minting another.
      const id =
        active.id ??
        read().find((tab) => tab.route === active.route && tab.link === active.link)?.id ??
        crypto.randomUUID();
      focus(id);
      if (!tabs.some((tab) => tab.id === id && tab.link === active.link))
        await put(id, active.route, active.link);
      if (router.state.location.href !== location.href) return;
      if (tagged?.id !== id || tagged.route !== active.route)
        await commitAddress(router, location.pathname, rawQuery(router), {
          state: { ...location.state, __peRouteTab: { id, route: active.route } },
          replace: true,
          ignoreBlocker: true,
        });
    })().catch(fail);
  }, [active?.id, active?.link, active?.route, tagged?.id, tagged?.route, restoring, ready]);

  // The command id names the last explicit open this Place rendered for its conversation; it
  // survives same-Place Page moves but not a change of the thread association.
  const lastThread = useRef(thread);
  useEffect(() => {
    if (lastThread.current === thread) return;
    lastThread.current = thread;
    const at = router.state.location;
    if (!historyOf(at.state).__peViewOpenCommandId) return;
    void commitAddress(router, at.pathname, rawQuery(router), {
      state: { ...at.state, __peViewOpenCommandId: undefined },
      replace: true,
      ignoreBlocker: true,
    });
  }, [thread]);

  /** Every move keeps the selected `?thread`; an ordinary move clears an explicit open's id. */
  const navigate = async (
    destination: string,
    id: string | null,
    replace = false,
    command?: string,
  ) => {
    const key =
      read().find((tab) => tab.id === id)?.route ??
      tabRouteAt(new URL(destination, "http://tab.invalid").pathname);
    if (key && !canonical(key, destination).ok) throw Error(`Route ${key} is unavailable`);
    const url = new URL(destination, "http://tab.invalid");
    focus(id);
    // A Place is its own scope: its link's bytes are the Page, with no root carry retention.
    const query = url.searchParams;
    const thread = rawQuery(router).get("thread");
    query.delete("thread");
    if (thread) query.set("thread", thread);
    query.delete("shell");
    if (surface === "tray") query.set("shell", "tray");
    await commitAddress(router, url.pathname, query, {
      state: {
        ...router.state.location.state,
        __peRouteTab: id && key ? { id, route: key } : undefined,
        __peViewOpenCommandId: command,
      },
      replace,
    });
  };
  /** A real selected chat records the Place it is talking about; drafts and others record nothing. */
  const recordPlace = (owner: string, tabRoute: string, tabLink: string) => {
    if (
      !owner ||
      !remote ||
      (owner !== promoted.current && !knowsThread(frame.read(frame.view()), owner))
    )
      return;
    void peClient
      .call("thread.place", { params: { id: owner }, body: { route: tabRoute, link: tabLink } })
      .catch(fail);
  };
  const select = (tab: ThreadTab, replace = false) => {
    const checked = canonical(tab.route, tab.link);
    if (!checked.ok) return Promise.reject(Error(checked.error));
    return navigate(checked.link, tab.id, replace);
  };
  const open = async <R extends RouteKey>(
    targetRoute: R,
    page?: LinkPage<R>,
    explicit?: Pick<Carry, "target" | "work">,
    keep = false,
  ) => {
    if (targetRoute === "chat") {
      setFailure(`This route has no saved Place contract: ${targetRoute}`);
      return false;
    }
    try {
      const at = routeAddress(targetRoute);
      const binding = explicit ?? { target: carry.target, work: carry.work };
      const wanted = bindingOf(targetRoute, at.link(page, binding));
      const existing = read().find(
        (tab) =>
          tab.route === targetRoute && (!remote || bindingOf(targetRoute, tab.link) === wanted),
      );
      const nextLink =
        page === undefined && explicit === undefined && existing
          ? existing.link
          : at.link(
              keep && existing ? { ...at.read(params(existing.link)).page, ...page } : page,
              binding,
            );
      const checked = canonical(targetRoute, nextLink);
      if (!checked.ok) throw Error(checked.error);
      const id = existing ? existing.id : crypto.randomUUID();
      await put(id, targetRoute, checked.link);
      await navigate(checked.link, id);
      return router.state.location.pathname === routeAddress(targetRoute).path;
    } catch (error) {
      fail(error);
      return false;
    }
  };

  // Pea's explicit open, delivered live to the browser showing its conversation. Held even at /pea.
  const realThread = Boolean(thread) && knowsThread(snapshot, thread);
  const onOpen = useCallback(
    (event: RouteViewOpenIntent) => {
      if (
        event.type !== "route-view-open" ||
        !routeViewOpenedSchema.safeParse({ thread: event.thread, link: event.link }).success ||
        !z.uuid().safeParse(event.commandId).success
      )
        return;
      if (event.thread !== router.state.location.search.thread) return;
      const checked = canonical(event.route, event.link);
      if (!checked.ok) return;
      const wanted = bindingOf(event.route, checked.link);
      // The exact binding's Place is focused with its saved Page unchanged (Pea patches only the
      // fields it names next); a new binding opens at the base link's default Page.
      const existing = read().find(
        (tab) => tab.route === event.route && bindingOf(tab.route, tab.link) === wanted,
      );
      void (async () => {
        if (existing) await navigate(existing.link, existing.id, false, event.commandId);
        else {
          const id = crypto.randomUUID();
          await put(id, event.route, checked.link);
          await navigate(checked.link, id, false, event.commandId);
        }
        recordPlace(event.thread, event.route, checked.link);
      })().catch(fail);
    },
    [router, thread, remote, surface],
  );
  useHostEvents(realThread && remote, onOpen);

  return {
    open,
    closedWork,
    // A Work press opens this window's Place holding that Work (its Page and id kept), else a
    // new one at the resumed url. The selected `?thread` stays selected.
    work: async (owner: string, workRoute: string, resumed?: Resumed, closed?: ClosedWork) => {
      try {
        const saved = read().find((tab) =>
          resumed ? holdsWork(tab, workRoute, resumed) : !remote && tab.route === workRoute,
        );
        const builtin = routeOf(workRoute);
        const destination = saved
          ? rebased(saved, resumed?.url ?? null)
          : (resumed?.url ??
            publicRoutes.declaration(workRoute)?.address ??
            (builtin ? routeAddress(builtin).link() : ""));
        const id = saved?.id ?? crypto.randomUUID();
        const checked = canonical(workRoute, destination);
        if (!checked.ok) throw Error(checked.error);
        await put(id, workRoute, checked.link);
        setClosedWork(
          closed ? { ...closed, thread: owner, reason: resumed?.reason ?? null, place: id } : null,
        );
        await navigate(destination, id);
        // The row may belong to another thread: the selected chat stays selected and is the one
        // that learns this Place.
        recordPlace(router.state.location.search.thread ?? "", workRoute, destination);
        focusQuiet(document.querySelector<HTMLElement>('[data-pane-id="end"]'));
      } catch (error) {
        fail(error);
      }
    },
    // First Send promotes the draft in place: the visible tool stays open and visible.
    promote: async (owner: string) => {
      const at = router.state.location;
      const query = rawQuery(router);
      query.set("thread", owner);
      await commitAddress(router, at.pathname, query, {
        state: { ...at.state },
        replace: true,
      });
      if (router.state.location.search.thread === owner) promoted.current = owner;
    },
    // A Send while a tool is the current Place names it to that chat.
    sent: (owner: string) => {
      const at = tabRouteAt(router.state.location.pathname);
      const owned = at && subjectState(at, params(router.state.location.href)).link;
      const link = !at
        ? null
        : owned !== undefined
          ? owned
          : unowned(at, String(rawQuery(router)), router.state.location.search, !remote);
      if (at && link) recordPlace(owner, at, link);
    },
    route,
    tabs,
    active: active?.id ? { id: active.id } : null,
    ready,
    target: carry.target,
    failure: failure ?? error,
    document: {
      key: targeted.documentKey,
      title: targeted.documentTitle,
      closed: targeted.bindingLost !== null,
      busy: targeted.busy,
    },
    select: (tab: ThreadTab) => select(tab).catch(fail),
    // The band picker's act for any Place: show the Place, then push its new pin with the picker
    // mark, so admission pins it and parks the fields the old document owns (TransitionAdmission
    // `Picker`). `null` unpins. The frame never writes the address itself.
    retarget: async (tab: ThreadTab, key: string | null) => {
      try {
        if (key !== null && parseTarget(key) === null) throw Error(`Not a document key: ${key}`);
        if (placeCarry(tab.route, tab.link).target === (key ?? undefined)) return;
        if (active?.id !== tab.id) await select(tab);
        const address = admittedRouterAddress(router.history);
        const search = address.read();
        if (key) search.set("target", key);
        else search.delete("target");
        address.write(search, "push", true);
      } catch (error) {
        fail(error);
      }
    },
    chat: () =>
      navigate(
        routeAddress("chat").link({}, { target: carry.target, work: carry.work }),
        null,
      ).catch(fail),
    close: async (tab: Pick<ThreadTab, "id">) => {
      try {
        const index = tabs.findIndex((item) => item.id === tab.id);
        const rest = read().filter((item) => item.id !== tab.id);
        if (active?.id === tab.id) {
          const next = rest[Math.min(index, rest.length - 1)];
          await commit(rest);
          await navigate(next?.link ?? routeAddress("chat").link(), next?.id ?? null, true);
          return;
        }
        await commit(rest);
      } catch (error) {
        fail(error);
      }
    },
    duplicate: async () => {
      if (!active) return;
      try {
        const id = crypto.randomUUID();
        await put(id, active.route, active.link);
        await navigate(active.link, id);
      } catch (error) {
        fail(error);
      }
    },
  };
}

interface RetainedRoute {
  key: string;
  id: string | null;
  route: string;
  source: string;
  visible: boolean;
  Component: ComponentType;
  scope: RouteActivityScope;
  unmarkedEntry: object;
  dispose(): void;
}

/** A Place owns final disposal, including when an enclosing tools Activity folds. */
const RetainedPane = memo(function RetainedPane({
  entry,
  id,
  visible,
  renderRoute,
}: {
  entry: RetainedRoute;
  /** The entry's Place id, passed by value: the entry is mutated in place, so memo cannot see it. */
  id: string | null;
  visible: boolean;
  renderRoute: (body: ReactNode) => ReactNode;
}) {
  const root = useContext(KernelContext)?.root;
  const router = useRouter();
  const [lease] = useState(() =>
    root?.attach(
      entry.route,
      {
        entry: () => routerEntryToken(router.history.location.state).id,
        current: entry.scope.current,
      },
      () => entry.id,
    ),
  );
  const disposal = useRef<ReturnType<typeof setTimeout> | null>(null);
  // FOOTGUN: Activity disconnects layout/passive effects, including this pane when tools fold.
  // Insertion lifetime follows actual removal. Defer disposal past the commit, never update
  // owner subscribers inside insertion cleanup. Guard: "folding the outer tools Activity".
  useInsertionEffect(() => {
    if (disposal.current) clearTimeout(disposal.current);
    return () => {
      disposal.current = setTimeout(() => {
        if (lease) root?.retire(lease);
        entry.dispose();
      }, 0);
    };
  }, [entry, lease, root]);
  const Component = entry.Component;
  return (
    <AdmissionScope value={lease ?? null}>
      <PublicationScope value={lease?.publish ?? null}>
        <RouteActivity.Provider value={entry.scope}>
          <RouteVisibility.Provider value={visible}>
            <div
              className="size-full min-h-0 min-w-0 overflow-auto"
              data-route-tab={id ?? "enrolling"}
              hidden={!visible}
              inert={!visible}
            >
              <Activity mode={visible ? "visible" : "hidden"}>
                <PaneErrorBoundary>
                  <Suspense fallback={<PaneLoading what="route" />}>
                    {renderRoute(<Component />)}
                  </Suspense>
                </PaneErrorBoundary>
              </Activity>
            </div>
          </RouteVisibility.Provider>
        </RouteActivity.Provider>
      </PublicationScope>
    </AdmissionScope>
  );
});

/** Retain only visited leaf components. A retained Outlet would follow the active router. */
export function RetainedRoutes({
  route,
  active,
  tabs,
  ready,
  renderRoute,
}: {
  route: string | null;
  active: { id: string } | null;
  tabs: readonly ThreadTab[];
  ready: boolean;
  renderRoute: (body: ReactNode) => ReactNode;
}) {
  const router = useRouter();
  useSyncExternalStore(publicRoutes.subscribe, publicRoutes.revision, publicRoutes.revision);
  const location = useRouterState({ select: (state) => state.location });
  const tagged = historyOf(location.state).__peRouteTab;
  // Retention keys by this window's Place id. The selected conversation rides the visible entry's
  // search scope, so a chat switch or first-Send promotion never remounts a body.
  const selectedId = active?.id ?? (tagged?.route === route ? tagged.id : null);
  const retained = useRef<RetainedRoute[]>([]);
  for (const entry of retained.current) entry.visible = false;
  retained.current = retained.current.filter(
    (entry) =>
      (routeOf(entry.route) || publicRoutes.declaration(entry.route)) &&
      (entry.id
        ? !ready || entry.id === selectedId || tabs.some((tab) => tab.id === entry.id)
        : entry.route === route),
  );
  if (route) {
    const builtin = routeOf(route);
    const pathname =
      publicRoutes.declaration(route)?.address ??
      (builtin ? routeAddress(builtin).path : location.pathname);
    // N-03: retain codec text before resolving Page/target. Router-decoded JSON was dropped by
    // the Place's string-only address capture, retiring its document/Work when Activity hid it.
    const search = Object.freeze(Object.fromEntries(rawQuery(router)));
    const source = JSON.stringify(fixtureName(search));
    let entry = retained.current.find(
      (item) =>
        item.route === route &&
        (selectedId ? item.id === selectedId || item.id === null : item.id === null),
    );
    if (entry && entry.source !== source) {
      retained.current = retained.current.filter((item) => item !== entry);
      entry = undefined;
    }
    if (!entry) {
      const Component = Object.values(router.routesById).find(
        (entry) =>
          !entry.isRoot &&
          (entry.fullPath === pathname ||
            router.matchRoutes(location).some((match) => match.routeId === entry.id)),
      )?.options.component;
      if (!Component) throw Error(`No route component registered for ${pathname}`);
      const owners = new Set<{ dispose(): void }>();
      const disposed = new WeakSet<object>();
      const disposeOwner = (owner: { dispose(): void }) => {
        if (disposed.has(owner)) return;
        disposed.add(owner);
        owner.dispose();
      };
      const next: RetainedRoute = {
        key: crypto.randomUUID(),
        id: selectedId,
        route,
        source,
        visible: true,
        Component,
        unmarkedEntry: router.history.location.state,
        scope: {
          pathname,
          search,
          current: () => {
            if (!next.visible) return false;
            const at = currentLocation(router);
            const tab = historyOf(at.state).__peRouteTab;
            // An untagged entry at this path belongs to the untabbed route by key: its own address
            // push mints a new state object, and identity went stale until this bank re-rendered,
            // dropping readings and moves (2026-11-03). A tab not yet tagged keeps
            // the identity check.
            return (
              at.pathname === pathname &&
              (tab
                ? tab.id === next.id
                : next.id === null || router.history.location.state === next.unmarkedEntry)
            );
          },
          retain: (owner) => {
            owners.add(owner);
          },
          retire: (owner) => {
            owners.delete(owner);
            disposeOwner(owner);
          },
        },
        dispose: () => {
          next.visible = false;
          for (const owner of owners) disposeOwner(owner);
          owners.clear();
        },
      };
      // Typed/deep links can arrive before the host refuses an extra tab. Keep memory bounded too.
      retained.current = retained.current.slice(-(THREAD_TABS_MAX - 1));
      retained.current.push(next);
      entry = next;
    }
    entry.id = selectedId ?? entry.id;
    entry.visible = true;
    entry.unmarkedEntry = router.history.location.state;
    entry.scope.search = search;
  }
  return retained.current.map((entry) => (
    <RetainedPane
      key={entry.key}
      entry={entry}
      id={entry.id}
      visible={entry.visible}
      renderRoute={renderRoute}
    />
  ));
}
