import {
  canonicalPlace,
  placeCarry,
  routeAddress,
  routeAt,
  routeOf,
  routeViewOpenedSchema,
  documentKeySchema,
  pageOpenUrl,
  pageSlugOf,
  oneName,
  type RouteFacing,
  THREAD_TABS_MAX,
  withoutWindowKeys,
  type Carry,
  type LinkPage,
  type PlaceAct,
  type PlaceCommit,
  type RouteKey,
  type RouteViewOpenIntent,
  type ThreadTab,
} from "@pe/agent-contracts";
import { compareBasis, type Basis } from "@pe/runtime/basis";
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
import { addressHref } from "#/route/address-transport";
import { commitAddress, rawQuery, restorableTabSearch, restorePageSearch } from "#/route/url";
import { useRouteViewBridge } from "#/route/view-bridge";
import type { ClosedWork, Resumed } from "#/workbench/thread-work";
import type { createShellKernel, RootHandle, PlacePublication, ShellFrame } from "./kernel";
import { useKernel, useKernelRouteTarget } from "./kernel-scope";
import { appAtomRegistry } from "./owner";
import { admittedHref, admittedRouterAddress } from "./typed-address";

const threadIds = z.object({ directory: z.array(z.object({ id: z.string() })) });

function knowsThread(frame: ShellFrame | undefined, thread: string) {
  const threads = frame?.cut?.Threads.outcome;
  return (
    threads?.kind === "success" &&
    threadIds.safeParse(threads.value).data?.directory.some(({ id }) => id === thread) === true
  );
}

export const saveHostFields: NonNullable<Parameters<typeof createShellKernel>[0]["saveFields"]> = (
  body,
) => peClient.call("places.put", { body });

export const sendHostPlace: Parameters<typeof createShellKernel>[0]["sendPlace"] = (body) =>
  peClient.call("places.put", { body });

/** The Place an untagged entry on `pathname` is restored from: the focused one, else the last. */
function remembered(snapshot: ShellFrame, pathname: string) {
  const matches = snapshot.places.filter(
    (tab) => new URL(tab.link, "http://tab.invalid").pathname === pathname,
  );
  return matches.find(({ id }) => id === snapshot.focus) ?? matches.at(-1);
}
const memoryOf = (tab: ThreadTab | undefined) => (tab ? params(tab.link) : undefined);

/** Restore only an unclaimed entry, before device and tool admission. */
export function RestoreShellPage() {
  const { snapshot } = useKernel();
  const router = useRouter();
  const at = useRouterState({ select: (state) => state.location });
  const raw = rawQuery(router);
  const memory =
    "__pePageMove" in at.state || "__peRouteTab" in at.state
      ? undefined
      : restorableTabSearch(at.pathname, raw, memoryOf(remembered(snapshot, at.pathname)));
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

/**
 * What a navigation verb drew. It settles in the microtask checkpoint of the shell commit that
 * first draws the verb's outcome, so before that commit paints, and it never rejects.
 */
export type Landing =
  | { kind: "landed"; href: string; places?: Basis }
  | { kind: "stayed"; reason: "refused" | "superseded" | "unchanged" | "failed"; message?: string };

/** A verb's outcome: the address and Place tag it draws, and the host receipt it must draw. */
type Outcome = { href?: string; tab?: string | null; places?: Basis };
type Drawn = { href: string; tab: string | null; places: Basis | undefined };
const reached = (outcome: Outcome, at: Drawn) =>
  (outcome.href === undefined || (outcome.href === at.href && outcome.tab === at.tab)) &&
  (outcome.places === undefined ||
    (at.places !== undefined && compareBasis(at.places, outcome.places) >= 0));

/** The host refused a Places act. */
class Refused extends Error {}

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
  const query = withoutWindowKeys(new URLSearchParams(raw));
  query.delete("thread");
  const path = publicRoutes.declaration(route)?.address;
  return path ? `${path}${query.size ? `?${query}` : ""}` : null;
}

/** A matched Place keeps its Page and id and takes the resume's stable binding. */
function rebased(tab: ThreadTab, url: string | null): string {
  return url ? withTarget(tab.link, placeCarry(tab.route, url).target) : tab.link;
}

function pin(query: URLSearchParams, target: string | null | undefined) {
  if (target) query.set("target", target);
  else query.delete("target");
}

function withTarget(link: string, target: string | null | undefined) {
  const query = new URL(link, "http://tab.invalid");
  pin(query.searchParams, target);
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
  const carry = placeCarry(route ?? "chat", `${location.pathname}?${rawQuery(router)}`);
  // The Place address names the document this window works on.
  const targeted = useKernelRouteTarget(
    { needs: "document" },
    appAtomRegistry,
    undefined,
    carry.target ?? null,
  );
  useSubjects();
  const memory = remembered(snapshot, location.pathname);
  const explicit = new Set(new URLSearchParams(location.searchStr).keys());
  const search =
    restorePageSearch(
      "__pePageMove" in location.state || "__peRouteTab" in location.state
        ? undefined
        : restorableTabSearch(location.pathname, rawQuery(router), memoryOf(memory)),
      Object.fromEntries(Object.entries(location.search).filter(([key]) => explicit.has(key))),
    ) ?? {};
  // Admitted codecs consume raw history text; router JSON parsing is not their decoder.
  const subject = subjectState(route ?? "", Object.fromEntries(rawQuery(router)));
  const link =
    subject.link ?? (route ? unowned(route, String(rawQuery(router)), search, !remote) : null);
  const { places: tabs, ready, error } = snapshot;
  const [failure, setFailure] = useState<string | null>(null);
  const receipt = useRef<Extract<PlaceCommit, { kind: "place-saved" }> | null>(null);
  const adopted = useRef<ThreadTab | null>(null);
  const lastIntent = useRef(0);
  const fail = (error: unknown) =>
    setFailure(error instanceof Error ? error.message : String(error));
  const commit = async (act: PlaceAct) => {
    const attempt = ++lastIntent.current;
    const result = await root.actPlace(act);
    if (result.kind === "refused")
      throw new Refused(
        result.reason === "invalid-place-link"
          ? result.error
          : result.reason === "place-limit"
            ? PLACE_LIMIT
            : `Places update refused (${result.reason}).`,
      );
    if (lastIntent.current === attempt) setFailure(null);
    return result;
  };
  const put = async (
    tabRoute: string,
    tabLink: string,
    prior?: ThreadTab,
    mode: "reuse" | "duplicate" = "reuse",
  ) => {
    const checked = canonical(tabRoute, tabLink);
    if (!checked.ok) throw Error(checked.error);
    const at = new Date().toISOString();
    const place = { id: crypto.randomUUID(), route: tabRoute, link: checked.link, at };
    const result = await commit(
      prior
        ? { kind: "retarget-place", reads: {}, prior, link: checked.link, at }
        : { kind: "enroll-place", reads: {}, place, mode },
    );
    if (result.kind !== "place-saved") throw Error("The host did not return the saved Place.");
    receipt.current = result;
    return result;
  };
  const tagged = historyOf(location.state).__peRouteTab;
  const streamed = snapshot.cut?.Places.basis;
  const acknowledged = receipt.current;
  const unreached =
    acknowledged && streamed && compareBasis(acknowledged.bases.Places, streamed) > 0
      ? acknowledged.place
      : undefined;
  // A receipt can lead the stream. Use its row for this history tag until the stream catches up.
  const taggedId = tagged?.route === route ? tagged?.id : undefined;
  const matchesBinding = (tab: ThreadTab) =>
    route && link && tab.route === route && bindingOf(route, tab.link) === bindingOf(route, link);
  const current =
    route && link
      ? taggedId
        ? taggedId === unreached?.id
          ? unreached
          : tabs.find((tab) => tab.id === taggedId)
        : (tabs.find((tab) => tab.route === route && tab.link === link) ??
          tabs.find((tab) => tab.id === snapshot.focus && matchesBinding(tab)) ??
          tabs.find(matchesBinding))
      : undefined;
  // An untagged entry waits for its page to be restored from the Place remembered on its path,
  // unless that Place already holds this entry's own link: then there is nothing to restore. The
  // stream can show a row this window just enrolled before the history tag naming it is written.
  const restoring =
    !(current && current.id === memory?.id && current.link === link) &&
    Object.keys(search).some((key) => !(key in location.search));
  const priorForCurrent = () =>
    current && adopted.current?.id === current.id ? adopted.current : current;
  // The visible tool is a Place: record its current link and tag history with its id.
  useEffect(() => {
    if (!route || !link || restoring || !ready || !canonical(route, link).ok) return;
    if (taggedId && !current) return; // Another window closed this saved Place.
    let reached = true;
    void (async () => {
      const prior = priorForCurrent();
      const shown = current?.link === link ? current : prior;
      const row = shown?.link === link ? shown : (await put(route, link, prior)).place;
      if (!reached || router.state.location.href !== location.href) return;
      adopted.current = row;
      const { id } = row;
      focus(id);
      if (taggedId !== id)
        await commitAddress(router, location.pathname, rawQuery(router), {
          state: { ...location.state, __peRouteTab: { id, route } },
          replace: true,
          ignoreBlocker: true,
        });
    })().catch((error) => {
      if (reached) fail(error);
    });
    return () => {
      reached = false;
    };
  }, [link, route, taggedId, restoring, ready, location.state.__TSR_key]);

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

  // One waiter list, settled by the layout effect of every shell commit. The desk and every other
  // shell surface read this same location and Places snapshot, so they draw in this commit too.
  const waiters = useRef<(Outcome & { settle: (landing: Landing) => void })[]>([]);
  const drawn = useRef<Drawn | null>(null);
  useLayoutEffect(() => {
    const at: Drawn = {
      href: location.href,
      tab: tagged?.id ?? null,
      places: streamed,
    };
    drawn.current = at;
    const landed = waiters.current.findLastIndex(
      (waiter) => waiter.href !== undefined && reached(waiter, at),
    );
    waiters.current = waiters.current.filter((waiter, index) => {
      if (reached(waiter, at))
        waiter.settle({ kind: "landed", href: at.href, ...(at.places && { places: at.places }) });
      // A later verb's address drew first, so this one's never will.
      else if (waiter.href !== undefined && index < landed)
        waiter.settle({ kind: "stayed", reason: "superseded" });
      else return true;
      return false;
    });
  });
  /** Register `outcome`'s waiter, then `write` it. An outcome already drawn does not wait. */
  const land = (outcome: Outcome, write?: () => void) =>
    new Promise<Landing>((settle) => {
      const at = drawn.current;
      if (!at || !reached(outcome, at)) waiters.current.push({ ...outcome, settle });
      else if (outcome.places) settle({ kind: "landed", href: at.href, places: at.places! });
      else settle({ kind: "stayed", reason: "unchanged" });
      write?.();
    });
  /** The href the router draws for history text `raw`, normalized as history normalizes a write. */
  const drawnHref = (raw: string) => {
    const { pathname, search, hash } = new URL(raw, window.location.href);
    return router.parseLocation({ href: raw, pathname, search, hash, state: {} } as never).href;
  };
  const stayed = (error: unknown): Landing => {
    fail(error);
    return {
      kind: "stayed",
      reason: error instanceof Refused ? "refused" : "failed",
      message: error instanceof Error ? error.message : String(error),
    };
  };
  /** The shell's admitted address write: window keys, the stage, the picked document. */
  const write = (
    search: URLSearchParams,
    history: "push" | "replace",
    picker = false,
    places?: Basis,
  ) => {
    const at = router.history.location;
    const tab = historyOf(at.state).__peRouteTab?.id ?? null;
    return land({ href: drawnHref(admittedHref(at, search)), tab, places }, () =>
      admittedRouterAddress(router.history).write(search, history, picker),
    );
  };

  /**
   * Every move keeps the selected `?thread`; an ordinary move clears an explicit open's id.
   * `landing` is the verb's; `rendered` is the router's, once the route's own matches drew.
   */
  const navigate = (
    destination: string,
    id: string | null,
    {
      replace = false,
      command,
      places,
      facing,
    }: { replace?: boolean; command?: string; places?: Basis; facing?: RouteFacing } = {},
  ) => {
    const key =
      read().find((tab) => tab.id === id)?.route ??
      tabRouteAt(new URL(destination, "http://tab.invalid").pathname);
    if (key && !canonical(key, destination).ok) throw Error(`Route ${key} is unavailable`);
    const url = new URL(destination, "http://tab.invalid");
    focus(id);
    // A Place is its own scope: its link's bytes are the Page, with no root carry retention.
    const query = withoutWindowKeys(url.searchParams);
    const thread = rawQuery(router).get("thread");
    query.delete("thread");
    if (thread) query.set("thread", thread);
    if (surface === "tray") query.set("shell", "tray");
    // The one window key a navigation may set: Pea's open on a face (route-view `facing`).
    if (facing) query.set("facing", facing);
    const tab = id && key ? { id, route: key } : undefined;
    let rendered: Promise<unknown> = Promise.resolve();
    const landing = land(
      { href: drawnHref(addressHref(url.pathname, query)), tab: tab?.id ?? null, places },
      () => {
        rendered = commitAddress(router, url.pathname, query, {
          state: {
            ...router.state.location.state,
            __peRouteTab: tab,
            __peViewOpenCommandId: command,
          },
          replace,
        });
      },
    );
    return { landing, rendered };
  };
  const select = async (tab: ThreadTab) => {
    const checked = canonical(tab.route, tab.link);
    if (!checked.ok) throw Error(checked.error);
    return navigate(checked.link, tab.id).landing;
  };
  const open = async <R extends RouteKey>(
    targetRoute: R,
    page?: LinkPage<R>,
    explicit?: Pick<Carry, "target" | "work">,
    keep = false,
  ): Promise<Landing> => {
    if (targetRoute === "chat") {
      const message = `This route has no saved Place contract: ${targetRoute}`;
      setFailure(message);
      return { kind: "stayed", reason: "refused", message };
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
      const { place: saved, bases } = await put(targetRoute, nextLink, existing);
      return await navigate(saved.link, saved.id, { places: bases.Places }).landing;
    } catch (error) {
      return stayed(error);
    }
  };

  // Pea's explicit open, delivered live to the browser showing its conversation. Held even at /pea.
  const realThread = Boolean(thread) && knowsThread(snapshot, thread);
  const onOpen = useCallback(
    (event: RouteViewOpenIntent) => {
      if (
        event.type !== "route-view-open" ||
        !routeViewOpenedSchema.safeParse({
          thread: event.thread,
          link: event.link,
          facing: event.facing,
        }).success ||
        !z.uuid().safeParse(event.commandId).success
      )
        return;
      if (event.thread !== router.state.location.search.thread) return;
      const acknowledge = async (move: ReturnType<typeof navigate>, pageDrawn?: () => boolean) => {
        const landing = await move.landing;
        if (!event.acknowledge || (landing.kind === "stayed" && landing.reason !== "unchanged"))
          return;
        await move.rendered;
        const current = () => {
          const at = router.state.location;
          return (
            at.search.thread === event.thread &&
            historyOf(at.state).__peViewOpenCommandId === event.commandId
          );
        };
        if (pageDrawn) {
          const until = Date.now() + 5000;
          while (current() && Date.now() < until && !pageDrawn())
            await new Promise((resolve) => setTimeout(resolve, 50));
          if (!pageDrawn()) return;
        }
        if (!current()) return;
        await peClient.call("capabilities.opened", {
          body: { commandId: event.commandId, thread: event.thread },
        });
      };
      const page = pageOpenUrl(event.route);
      if (page) {
        const slug = pageSlugOf(event.route);
        if (slug === null) return;
        if (page !== event.link && !event.link.startsWith(`${page}?`)) return;
        const expected = new URL(event.link, window.location.origin);
        const query = Object.fromEntries(expected.searchParams);
        if (
          event.link.includes("#") ||
          expected.searchParams.size !== Object.keys(query).length ||
          (event.link !== page &&
            (!documentKeySchema.safeParse(query.target).success ||
              query.session === "" ||
              Object.keys(query).some((key) => key !== "target" && key !== "session")))
        )
          return;
        const bind = routeAddress("bind");
        const link = bind.link({
          page: oneName(slug),
          view: true,
          query,
        });
        const matches = (href: string, loaded = false) => {
          const actual = URL.parse(href);
          if (!actual) return false;
          // The Page can set its fragment before the shell observes the completed load.
          if (loaded) actual.hash = "";
          actual.searchParams.sort();
          return actual.href === expected.href;
        };
        expected.searchParams.sort();
        const drawn = () =>
          router.state.location.pathname === bind.path &&
          Array.from(document.querySelectorAll<HTMLIFrameElement>("iframe[data-page-viewer]")).some(
            (frame) => {
              if (frame.closest("[hidden], [inert]") || !matches(frame.src)) return false;
              const doc = frame.contentDocument;
              return (
                doc?.readyState === "complete" &&
                matches(doc.URL, true) &&
                doc.querySelector('meta[name="pe-page"]')?.getAttribute("content") === event.route
              );
            },
          );
        void acknowledge(navigate(link, null, { command: event.commandId }), drawn).catch(fail);
        return;
      }
      const checked = canonical(event.route, event.link);
      if (!checked.ok) return;
      const wanted = bindingOf(event.route, checked.link);
      // The exact binding's Place is focused with its saved Page unchanged (Pea patches only the
      // fields it names next); a new binding opens at the base link's default Page.
      const existing = read().find(
        (tab) => tab.route === event.route && bindingOf(tab.route, tab.link) === wanted,
      );
      void (async () => {
        const saved = existing ?? (await put(event.route, checked.link)).place;
        const move = navigate(saved.link, saved.id, {
          command: event.commandId,
          facing: event.facing,
        });
        await acknowledge(move);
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
    work: async (
      owner: string,
      workRoute: string,
      resumed?: Resumed,
      closed?: ClosedWork,
    ): Promise<Landing> => {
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
        const { place: admitted, bases } = await put(workRoute, destination, saved);
        setClosedWork(
          closed
            ? { ...closed, thread: owner, reason: resumed?.reason ?? null, place: admitted.id }
            : null,
        );
        const { landing, rendered } = navigate(admitted.link, admitted.id, {
          places: bases.Places,
        });
        const landed = await landing;
        // The Work's pane is the route's, which draws after the shell's commit.
        void rendered.then(() =>
          focusQuiet(document.querySelector<HTMLElement>('[data-pane-id="end"]')),
        );
        return landed;
      } catch (error) {
        return stayed(error);
      }
    },
    // Send supplies the current Place as session context.
    workLink: () => {
      const at = tabRouteAt(router.state.location.pathname);
      const owned = at && subjectState(at, params(router.state.location.href)).link;
      const link = !at
        ? null
        : owned !== undefined
          ? owned
          : unowned(at, String(rawQuery(router)), router.state.location.search, !remote);
      return link ?? undefined;
    },
    route,
    tabs,
    active: current ? { id: current.id } : null,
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
    select: (tab: ThreadTab) => select(tab).catch(stayed),
    write: (search: URLSearchParams, history: "push" | "replace") =>
      write(search, history).catch(stayed),
    // The picker mark lets admission park the fields of the old document.
    retarget: async (tab: ThreadTab | null, key: string | null): Promise<Landing> => {
      try {
        if (key !== null && parseTarget(key) === null) throw Error(`Not a document key: ${key}`);
        if ((tab ? placeCarry(tab.route, tab.link).target : carry.target) === (key ?? undefined))
          return { kind: "stayed", reason: "unchanged" };
        // The address edit can finish saving after this callback rendered.
        const picked = tab ?? priorForCurrent();
        if (tab && current?.id !== tab.id) await select(tab);
        const at = router.history.location;
        let places: Basis | undefined;
        if (picked) {
          const wanted = withTarget(current?.id === picked.id && link ? link : picked.link, key);
          const { place: saved, bases } = await put(picked.route, wanted, picked);
          key = placeCarry(saved.route, saved.link).target ?? null;
          if (router.history.location !== at) return { kind: "stayed", reason: "superseded" };
          adopted.current = saved;
          places = bases.Places;
        }
        const search = rawQuery(router);
        pin(search, key);
        return await write(search, "push", true, places);
      } catch (error) {
        return stayed(error);
      }
    },
    chat: async (): Promise<Landing> => {
      try {
        return await navigate(
          routeAddress("chat").link({}, { target: carry.target, work: carry.work }),
          null,
        ).landing;
      } catch (error) {
        return stayed(error);
      }
    },
    close: async (tab: ThreadTab): Promise<Landing> => {
      try {
        const at = router.history.location;
        const result = await commit({ kind: "close-place", reads: {}, prior: tab });
        if (result.kind !== "place-closed") throw Error("The host did not return a closed Place.");
        if (current?.id === tab.id && router.history.location === at) {
          const latest = frame.read(frame.view());
          const basis = latest?.cut?.Places.basis;
          const index = tabs.findIndex(({ id }) => id === tab.id);
          const next =
            latest && basis && compareBasis(basis, result.bases.Places) > 0
              ? (latest.places.find(({ id }) => id === result.next?.id) ??
                latest.places[Math.min(index, latest.places.length - 1)])
              : result.next;
          return await navigate(next?.link ?? routeAddress("chat").link(), next?.id ?? null, {
            replace: true,
            places: result.bases.Places,
          }).landing;
        }
        return await land({ places: result.bases.Places });
      } catch (error) {
        return stayed(error);
      }
    },
    duplicate: async (): Promise<Landing> => {
      if (!route || !link) return { kind: "stayed", reason: "unchanged" };
      try {
        const { place: saved, bases } = await put(route, link, undefined, "duplicate");
        return await navigate(saved.link, saved.id, { places: bases.Places }).landing;
      } catch (error) {
        return stayed(error);
      }
    },
  };
}
