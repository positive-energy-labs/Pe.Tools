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
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { z } from "zod";
import { focusQuiet } from "@pe/kit/lib/utils";
import { subjectState, useSubjects } from "@pe/web-kernel/shell/subject";
import { fixtureName } from "@pe/web-kernel/shell/fixture-name";
import { useEnvironmentAccess } from "#/host/environment-state";
import { peClient } from "#/host/pe-client";
import { useHostEvents } from "#/host/resource-stream";
import { useSurfaceHost } from "#/navigation/surface-host";
import { publicRoutes } from "#/route/route-discovery";
import { parseTarget } from "#/route/target-codec";
import { commitAddress, rawQuery, restorableTabSearch, restorePageSearch } from "#/route/url";
import { useRouteViewBridge } from "#/route/view-bridge";
import type { ClosedWork, Resumed } from "#/workbench/thread-work";
import type { createShellKernel, RootHandle, PlacePublication, ShellFrame } from "./kernel";
import { useKernel, useKernelRouteTarget } from "./kernel-scope";
import { appAtomRegistry } from "./owner";
import { admittedRouterAddress } from "./typed-address";

const threadIds = z.object({ heads: z.array(z.object({ id: z.string() })) });

function knowsThread(frame: ShellFrame | undefined, thread: string) {
  const threads = frame?.cut?.Threads.outcome;
  return (
    threads?.kind === "success" &&
    threadIds.safeParse(threads.value).data?.heads.some(({ id }) => id === thread) === true
  );
}

export const saveHostFields: NonNullable<Parameters<typeof createShellKernel>[0]["saveFields"]> = (
  body,
) => peClient.call("places.put", { body });

export const saveHostPlaces: Parameters<typeof createShellKernel>[0]["savePlaces"] = (
  places,
  basis,
) =>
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

export function PublishedPlace({ view }: { view: PlacePublication }) {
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

export function restorePlaceFocus(root: RootHandle) {
  try {
    root.focus(sessionStorage.getItem("pe.place.focus"));
  } catch {
    /* Window storage is optional. */
  }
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
  return route === "chat" || route === "home" ? null : route;
};

const tabHistory = z.object({
  __peRouteTab: z.object({ id: z.string(), route: z.string() }).optional(),
  /** The explicit Pea open this Place answers; page-local, never in the URL or a Place link. */
  __peViewOpenCommandId: z.string().optional(),
});
export const historyOf = (state: unknown) => tabHistory.safeParse(state).data ?? {};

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
    currentWork: carry.work,
    failure: failure ?? error,
    document: {
      key: targeted.documentKey,
      title: targeted.documentTitle,
      bound:
        targeted.resolution.kind === "resolved" && targeted.resolution.target.kind === "document",
      closed: targeted.bindingLost !== null,
      busy: targeted.busy,
    },
    select: (tab: ThreadTab) => select(tab).catch(fail),
    // The document picker's act for any Place: show the Place, then push its new pin with the picker
    // mark, so admission pins it and parks the fields the old document owns (TransitionAdmission
    // `Picker`). `null` unpins. The frame never writes the address itself.
    retarget: async (tab: ThreadTab | null, key: string | null) => {
      try {
        if (key !== null && parseTarget(key) === null) throw Error(`Not a document key: ${key}`);
        if ((tab ? placeCarry(tab.route, tab.link).target : carry.target) === (key ?? undefined))
          return;
        if (tab && active?.id !== tab.id) await select(tab);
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
