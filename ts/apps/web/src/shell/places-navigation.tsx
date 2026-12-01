import {
  documentKeySchema,
  documentFields,
  placeFieldsOf,
  linkDocument,
  openerOf,
  placeBinding,
  placeLink,
  placeSearch,
  placeValues,
  samePlaceValue,
  routeAddress,
  routeAt,
  routeOf,
  routeViewOpenedSchema,
  THREAD_TABS_MAX,
  windowKeys,
  nameOf,
  type Carry,
  type LinkPage,
  type Place,
  type PlaceAct,
  type RouteFacing,
  type RouteKey,
  type RouteViewOpenIntent,
} from "@pe/agent-contracts";
import { compareBasis, type Basis } from "@pe/runtime/basis";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { z } from "zod";
import { focusQuiet } from "@pe/kit/lib/utils";
import { subjectState, useSubjects } from "@pe/web-kernel/shell/subject";
import { useEnvironmentAccess } from "#/host/environment-state";
import { usePageNeed, usePageOpening } from "#/page/opening";
import { peClient } from "#/host/pe-client";
import { READING_DEADLINE_MS, useHostEvents } from "#/host/resource-stream";
import { useSurfaceHost } from "#/navigation/surface-host";
import { publicRoutes } from "#/route/route-discovery";
import { parseTarget } from "#/route/target-codec";
import { addressHref } from "#/route/address-transport";
import { commitAddress, rawQuery } from "#/route/url";
import { useRouteViewBridge } from "#/route/view-bridge";
import type { ClosedWork, Resumed } from "#/workbench/thread-work";
import type { createShellKernel, RootHandle, PlacePublication, ShellFrame } from "./kernel";
import { useKernel, useKernelRouteTarget } from "./kernel-scope";
import { appAtomRegistry } from "./owner";
import { withView, type AdmittedAddressPort, type FieldPatch } from "./typed-address";
import { registeredPlace } from "./places";

const threadIds = z.object({ directory: z.array(z.object({ id: z.string() })) });
/** The host's Save As journal: a patch names how many of its entries the window had seen. */
const saveAsJournal = z.object({ saveAs: z.array(z.unknown()).default([]) });

function knowsThread(frame: ShellFrame | undefined, thread: string) {
  const threads = frame?.cut?.Threads.outcome;
  return (
    threads?.kind === "success" &&
    threadIds.safeParse(threads.value).data?.directory.some(({ id }) => id === thread) === true
  );
}

export const sendHostPlace: Parameters<typeof createShellKernel>[0]["sendPlace"] = (body) =>
  peClient.call("places.put", { body });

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
const CLOSED = "This Place was closed.";

/**
 * What a navigation verb drew. It settles in the microtask checkpoint of the shell commit that
 * first draws the verb's outcome, so before that commit paints, and it never rejects.
 */
export type Landing =
  | { kind: "landed"; href: string; places?: Basis }
  | {
      kind: "stayed";
      reason: "refused" | "superseded" | "unchanged" | "failed" | "closed";
      message?: string;
    };

/** A verb's outcome: the address and Place it draws, and the commit the stream must cover. */
type Outcome = { href?: string; tab?: string | null; places?: Basis };
type Drawn = { href: string; tab: string | null; places: Basis | undefined };
const reached = (outcome: Outcome, at: Drawn) =>
  (outcome.href === undefined || (outcome.href === at.href && outcome.tab === at.tab)) &&
  (outcome.places === undefined ||
    (at.places !== undefined && compareBasis(at.places, outcome.places) >= 0));

/** The host refused a Places act. */
class Refused extends Error {}

/** The path a Place of `route` shows at. */
function placePath(route: string) {
  const builtin = routeOf(route);
  return publicRoutes.declaration(route)?.address ?? (builtin ? routeAddress(builtin).path : null);
}

/** A sendable link to Place `row` (Ctrl+L, Send's context): its route and stored fields only. */
export function linkOf(row: Place) {
  const path = placePath(row.route);
  return path ? placeLink(path, row, registeredPlace(row.route)) : null;
}

/** What an opener names: a document, Work, and field values. */
type Opener = Pick<Place, "document" | "work" | "fields">;
/** The opener a link names on `route`, each field read by its declared codec; else refused. */
function openerAt(route: string, search: URLSearchParams): Opener {
  const read = openerOf(route, search, registeredPlace(route));
  if (!read.ok) throw new Refused(read.error);
  return read.opener;
}

/** Reuse a Place only when it owns the same Work key. */
function holdsWork(row: Place, route: string, resumed: Resumed): boolean {
  const key = resumed.key;
  if (row.route !== route || !key) return false;
  if (key.binding === "workspace") return row.work === key.work;
  return row.work === null && parseTarget(row.document ?? undefined) === key.target;
}

/** The route a Place shows at `pathname`: any but Pea's own page. */
const tabRouteAt = (pathname: string) => {
  if (pathname === routeAddress("chat").path) return null;
  const route = publicRoutes.byAddress(pathname)?.manifest.key ?? routeAt(pathname);
  return route === "chat" || route === "home" ? null : route;
};

/** The Place an address shows: a window key, never one of a Place's fields. */
export const placeOf = (search: string) => new URLSearchParams(search).get("place");

/** The keys an address keeps beside `?place=`: the window's, its conversation and its fixture. */
const kept = new Set<string>([...windowKeys, "thread", "fixture"]);

/** What the window shows on a Place route: the Place, or an opener the host has not answered. */
type Shown = { kind: "none" } | { kind: "opening" } | { kind: "place"; id: string };

/**
 * The host's Places and this window's view of them (`PlaceStore.tla`). The host row is the one
 * store of a Place's fields. The address names the shown Place (`?place=`) with the window's keys;
 * it is never compared with the row and never saved. An address with fields is an opener: the host
 * opens or finds the Place, and the entry is replaced by `?place=`. A live `?place=` wins over any
 * fields. Back and Forward only change which Place is shown; a field change makes no entry.
 */
function useNavigationInput() {
  const shell = useKernel();
  const { root, snapshot, frame } = shell;
  const { remote } = useEnvironmentAccess();
  const [closedWork, setClosedWork] = useState<
    (ClosedWork & { thread: string; reason: string | null; place: string }) | null
  >(null);
  const focus = (id: string | null) => {
    root.focus(id);
    try {
      if (id) sessionStorage.setItem("pe.place.focus", id);
      else sessionStorage.removeItem("pe.place.focus");
    } catch {
      /* The address remains authoritative. */
    }
  };
  // ADR 0062 rule 5: a Page opened with no document is recorded on the sole one it needs, or none.
  const pageOpening = usePageOpening();
  useSyncExternalStore(publicRoutes.subscribe, publicRoutes.revision, publicRoutes.revision);
  useSubjects();
  const router = useRouter();
  const { surface, paneSession } = useSurfaceHost();
  const location = useRouterState({ select: (state) => state.location });
  const thread = location.search.thread ?? "";
  const route = tabRouteAt(location.pathname);
  const { places: tabs, ready, error } = snapshot;
  const [failure, setFailure] = useState<string | null>(null);
  const fail = (error: unknown) =>
    setFailure(error instanceof Error ? error.message : String(error));

  /** The window reads Places only from the stream; a host answer is "committed at" or "refused". */
  const stream = () => {
    const latest = frame.read(frame.view());
    return { rows: latest?.places ?? [], basis: latest?.cut?.Places.basis };
  };
  const rowOf = (id: string) => stream().rows.find((row) => row.id === id) ?? null;
  /** Settles once the stream's Places basis reaches `basis`. */
  const streamReaches = (basis: Basis, signal?: AbortSignal) =>
    new Promise<void>((resolve) => {
      const covered = () => {
        const at = stream().basis;
        return at !== undefined && compareBasis(at, basis) >= 0;
      };
      if (covered()) return resolve();
      const finish = () => {
        stop();
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      const stop = frame.subscribe(() => {
        if (covered()) finish();
      });
      signal?.addEventListener("abort", finish, { once: true });
    });
  /** The Places basis the stream must reach before the next act: the last commit's. */
  const floor = useRef<Basis | null>(null);
  /** One act in flight, each built at its turn from the stream once it covers the last commit. */
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const serial = <T,>(turn: () => Promise<T>): Promise<T> => {
    const next = queue.current.then(async () => {
      if (floor.current) await streamReaches(floor.current);
      return turn();
    });
    queue.current = next.catch(() => undefined);
    return next;
  };
  /** How many Save Ases this window has seen: a patch is renamed only through later ones. A
   *  failed Inventory reading forgets none it saw (else old renames would read as a move). */
  const seenSaveAs = useRef(0);
  const journal = () => {
    const outcome = frame.read(frame.view())?.cut?.Inventory.outcome;
    const seen =
      outcome?.kind === "success"
        ? saveAsJournal.safeParse(outcome.value).data?.saveAs.length
        : undefined;
    if (seen !== undefined) seenSaveAs.current = seen;
    return seenSaveAs.current;
  };
  journal(); // every frame this window draws is one it saw
  const lastIntent = useRef(0);
  /** Send `act`. The host holds it through a Save As; a commit raises the floor to its bases. */
  const commit = async (act: PlaceAct) => {
    const attempt = ++lastIntent.current;
    const result = await root.actPlace(act);
    if (result.kind === "refused")
      throw new Refused(
        result.reason === "invalid-place-link"
          ? result.error
          : result.reason === "place-limit"
            ? PLACE_LIMIT
            : result.reason === "missing"
              ? CLOSED
              : result.reason === "moved"
                ? "This Place moved to another document before your change was saved, so it was not saved."
                : result.reason === "closed"
                  ? "That document is not open."
                  : `Places update refused (${result.reason}).`,
      );
    floor.current = result.bases.Places;
    if (lastIntent.current === attempt) setFailure(null);
    return result;
  };
  const now = () => new Date().toISOString();

  /** A Page's opener with no document names the sole one it needs (ADR 0062 rule 5). */
  const opening = (route: string, opener: Opener) => {
    if (route !== "page" || opener.document) return opener;
    const page = routeAddress("page").pageOf(opener.fields).page;
    const sole = documentKeySchema.safeParse(pageOpening.choose(nameOf(page)));
    return sole.success ? { ...opener, document: sole.data } : opener;
  };
  /** Open the Place `opener` names on `route`: the host finds the one holding it, or enrolls one. */
  const opened = async (
    route: string,
    opener: Opener,
  ): Promise<{ row: Place | null; places: Basis }> => {
    const { document, work, fields } = opening(route, opener);
    // An opener with fields finds the Place holding exactly them, or seeds one; with none, any
    // Place on its binding (PlaceStore.tla, HostApplies).
    const result = await commit({
      kind: "open-place",
      reads: {},
      id: crypto.randomUUID(),
      route,
      document,
      work,
      ...(Object.keys(fields).length ? { fields } : {}),
      at: now(),
    });
    if (result.kind !== "place-saved") throw Error("The host did not return an opened Place.");
    await streamReaches(result.bases.Places);
    return { row: rowOf(result.place.id), places: result.bases.Places };
  };

  // ---- What the window shows. Set at entry so this commit reads it.
  const shown = useRef<Shown>({ kind: "none" });
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const show = (next: Shown) => {
    shown.current = next;
    if (next.kind === "place") focus(next.id);
    redraw();
  };
  const entered = useRef<string | null>(null);
  const keyOf = (at: { href: string; state: { __TSR_key?: string } }) =>
    at.state.__TSR_key ?? at.href;

  /** The href the router draws for history text `raw`, normalized as history normalizes a write. */
  const drawnHref = (raw: string) => {
    const { pathname, search, hash } = new URL(raw, window.location.href);
    return router.parseLocation({ ...router.history.location, href: raw, pathname, search, hash })
      .href;
  };
  /** The address Place `row` shows at: `?place=` and the window keys, thread and fixture of `keep`. */
  const addressOf = (row: Place, keep: URLSearchParams) => {
    const query = new URLSearchParams([["place", row.id]]);
    for (const [key, value] of keep) if (kept.has(key) && key !== "place") query.append(key, value);
    return { pathname: placePath(row.route) ?? "/", query };
  };

  /**
   * An entry (a load, a reload, Back or Forward, a paste, a link): a live `?place=` is shown as
   * its row stands; otherwise the address's fields open a Place and the entry becomes its `?place=`.
   */
  const enter = (at: typeof location) => {
    const key = keyOf(at);
    entered.current = key;
    const route = tabRouteAt(at.pathname);
    if (!route) return show({ kind: "none" });
    const query = rawQuery(router);
    const id = query.get("place");
    const live = id ? rowOf(id) : null;
    if (live?.route === route) return show({ kind: "place", id: live.id });
    // A live Place under another route's path is shown at its own route's address.
    if (live) {
      show({ kind: "opening" });
      const { pathname, query: own } = addressOf(live, query);
      return void commitAddress(router, pathname, own, {
        state: { ...router.state.location.state },
        replace: true,
        ignoreBlocker: true,
      });
    }
    show({ kind: "opening" });
    void serial(async () => {
      if (id) throw new Refused(CLOSED);
      const opener = openerAt(
        route,
        new URLSearchParams([...query].filter(([name]) => !kept.has(name))),
      );
      // A bare route opens its most recent Place, the focused one first.
      const bare = !opener.document && !opener.work && !Object.keys(opener.fields).length;
      const rows = stream().rows.filter((row) => row.route === route);
      const recent = bare ? (rows.find(({ id }) => id === snapshot.focus) ?? rows.at(-1)) : null;
      return recent ?? (await opened(route, opener)).row;
    })
      .then((row) => {
        if (entered.current !== key) return;
        if (!row) throw new Refused(CLOSED);
        // The opener's entry becomes the Place's: a reload or Back shows it, never reopens.
        const { pathname, query } = addressOf(row, rawQuery(router));
        show({ kind: "place", id: row.id });
        void commitAddress(router, pathname, query, {
          state: { ...router.state.location.state },
          replace: true,
          ignoreBlocker: true,
        });
      })
      .catch((error: unknown) => {
        if (entered.current !== key) return;
        show({ kind: "none" });
        fail(error);
      });
  };
  const addressed = placeOf(location.searchStr);
  const addressedRow = tabs.find((tab) => tab.id === addressed);
  useEffect(() => {
    const paneReceivedPlace =
      surface === "revit-pane" && shown.current.kind === "none" && addressedRow;
    if (!ready || (entered.current === keyOf(location) && !paneReceivedPlace)) return;
    if (paneReceivedPlace) setFailure(null);
    enter(location);
  }, [location.href, location.state.__TSR_key, ready, surface, addressedRow]);

  // This render's view: an entry not yet taken shows its live `?place=` already.
  const pending = entered.current !== keyOf(location);
  const view: Shown = !pending
    ? shown.current
    : addressedRow?.route === route && addressedRow
      ? { kind: "place", id: addressedRow.id }
      : route
        ? { kind: "opening" }
        : { kind: "none" };
  const shownRow = view.kind === "place" ? tabs.find(({ id }) => id === view.id) : undefined;

  // One waiter list, settled by the layout effect of every shell commit. The desk and every other
  // shell surface read this same location and Places snapshot, so they draw in this commit too.
  const waiters = useRef<(Outcome & { settle: (landing: Landing) => void })[]>([]);
  const drawn = useRef<Drawn | null>(null);
  const streamed = snapshot.cut?.Places.basis;
  useLayoutEffect(() => {
    const at: Drawn = { href: location.href, tab: shownRow?.id ?? null, places: streamed };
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
  const stayed = (error: unknown): Landing => {
    fail(error);
    return {
      kind: "stayed",
      reason: error instanceof Refused ? "refused" : "failed",
      message: error instanceof Error ? error.message : String(error),
    };
  };

  /** Show Place `row` (or Pea's page, for null): a new entry. Every move keeps the `?thread`. */
  const navigate = (
    row: Place | null,
    {
      replace = false,
      places,
      facing,
    }: { replace?: boolean; places?: Basis; facing?: RouteFacing } = {},
  ) => {
    const keep = new URLSearchParams();
    const at = rawQuery(router);
    for (const key of ["thread", "fixture"]) {
      const value = at.get(key);
      if (value) keep.set(key, value);
    }
    if (surface === "tray") keep.set("shell", "tray");
    // The one window key a navigation may set: Pea's open on a face (route-view `facing`).
    if (facing) keep.set("facing", facing);
    const { pathname, query } = row
      ? addressOf(row, keep)
      : { pathname: String(routeAddress("chat").path), query: keep };
    const href = drawnHref(addressHref(pathname, query));
    let rendered: Promise<unknown> = Promise.resolve();
    const landing = land({ href, tab: row?.id ?? null, places }, () => {
      rendered = commitAddress(router, pathname, query, {
        state: { ...router.state.location.state },
        replace,
      });
    });
    return { landing, rendered };
  };
  const select = async (tab: Place) => {
    const { landing } = await serial(async () => {
      const row = rowOf(tab.id);
      if (!row) throw new Refused(CLOSED);
      return { landing: navigate(row).landing };
    });
    return landing;
  };

  /**
   * A field change on Place `id` (the person's or Pea's): saved while the row is on the document
   * they saw, as the Save Ases they had not seen renamed it. The page redraws from the row.
   */
  const patch = (id: string, fields: FieldPatch) => {
    const row = rowOf(id);
    if (!row) return Promise.reject(new Refused(`${CLOSED} Your change was not saved.`));
    // The page writes its link spelling; the row holds the values (`placeValues`).
    const values = placeValues(row.route, Object.entries(fields), registeredPlace(row.route));
    if (!values.ok) return Promise.reject(new Refused(values.error));
    const act = {
      kind: "patch-place" as const,
      reads: {},
      id,
      on: row.document,
      basis: journal(),
      patch: values.fields,
      at: now(),
    };
    return serial(() => commit(act)).catch((error: unknown) => {
      fail(error);
      throw error;
    });
  };
  /**
   * A window-key move (the desk, the face, a recorded point): never a save, and never a Back
   * step. It replaces the entry, so Back and Forward switch Places only.
   */
  const write = (search: URLSearchParams) => {
    const at = router.history.location;
    const query = withView(new URLSearchParams(at.search), search);
    return land(
      { href: drawnHref(addressHref(at.pathname, query)), tab: shownRow?.id ?? null },
      () =>
        void commitAddress(router, at.pathname, query, {
          state: { ...at.state },
          replace: true,
          ignoreBlocker: true,
        }),
    );
  };
  // Each Place's page port: stable per id, so a redraw never remounts the page.
  const verbs = useRef({ patch, write });
  verbs.current = { patch, write };
  const ports = useRef(new Map<string, AdmittedAddressPort>());
  const addressFor = useCallback((id: string): AdmittedAddressPort => {
    const known = ports.current.get(id);
    if (known) return known;
    /** The row's fields, document and Work, with the window keys while the window shows it. */
    const read = () => {
      const row = frame.read(frame.view())?.places.find((tab) => tab.id === id);
      const search = row ? placeSearch(row, registeredPlace(row.route)) : new URLSearchParams();
      const here = new URLSearchParams(router.history.location.search);
      const fixture = here.get("fixture");
      if (fixture) search.set("fixture", fixture);
      if (placeOf(router.history.location.search) !== id) return search;
      const viewed = withView(search, here);
      viewed.delete("place");
      const chat = here.get("thread");
      if (chat) viewed.set("thread", chat);
      return viewed;
    };
    const listeners = new Set<() => void>();
    const notify = () => listeners.forEach((listener) => listener());
    const port: AdmittedAddressPort = {
      read,
      // A refused patch redraws the page from the row it left as it was.
      patch: (fields) => void verbs.current.patch(id, fields).catch(notify),
      view: (search) => void verbs.current.write(search),
      subscribe(listener) {
        let last = read().toString();
        const changed = () => {
          const next = read().toString();
          if (next === last) return;
          last = next;
          listener();
        };
        listeners.add(listener);
        const stops = [frame.subscribe(changed), router.history.subscribe(changed)];
        return () => {
          listeners.delete(listener);
          stops.forEach((stop) => stop());
        };
      },
    };
    ports.current.set(id, port);
    return port;
  }, []);

  /** The document and Work the window works on: the shown Place's, else the address's. */
  const carry: Carry = shownRow
    ? { target: shownRow.document ?? undefined, work: shownRow.work ?? undefined }
    : {
        target: typeof location.search.target === "string" ? location.search.target : undefined,
        work: typeof location.search.work === "string" ? location.search.work : undefined,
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
      const { landing } = await serial(async () => {
        // A Page never borrows this window's document: it opens on the one its link names, else on
        // its opening (ADR 0062 rules 1 and 5).
        const binding =
          explicit ?? (targetRoute === "page" ? {} : { target: carry.target, work: carry.work });
        const opener = opening(
          targetRoute,
          openerAt(targetRoute, new URL(at.link(page, binding), "http://tab.invalid").searchParams),
        );
        const wanted = placeBinding(targetRoute, opener);
        const existing = stream().rows.findLast(
          (row) => row.route === targetRoute && placeBinding(row.route, row) === wanted,
        );
        // A Place that already holds every field the link names is a select: nothing is written.
        // `keep` moves that Place to the link's fields: a patch of only those that differ, so a
        // field another window or Pea changed meanwhile is never written back.
        const differs = Object.fromEntries(
          Object.entries(opener.fields).filter(
            ([name, value]) => !samePlaceValue(existing?.fields[name], value),
          ),
        );
        if (existing && (keep || !Object.keys(differs).length)) {
          if (!Object.keys(differs).length) return { landing: navigate(existing).landing };
          const result = await commit({
            kind: "patch-place",
            reads: {},
            id: existing.id,
            on: existing.document,
            basis: journal(),
            patch: differs,
            at: now(),
          });
          return { landing: navigate(existing, { places: result.bases.Places }).landing };
        }
        const { row, places } = await opened(targetRoute, opener);
        if (!row) throw new Refused(CLOSED);
        return { landing: navigate(row, { places }).landing };
      });
      return await landing;
    } catch (error) {
      return stayed(error);
    }
  };

  const paneDocument =
    surface === "revit-pane" && paneSession
      ? documentKeySchema.safeParse(
          pageOpening.roster
            ?.find((session) => session.connected && session.sessionId === paneSession)
            ?.openDocuments?.find((document) => document.isActive)?.key,
        ).data
      : undefined;
  const pageNeed = usePageNeed(
    surface === "revit-pane" && shownRow?.route === "page"
      ? nameOf(routeAddress("page").pageOf(shownRow.fields).page)
      : undefined,
    shownRow?.document,
  );
  const needsDocument =
    shownRow?.route !== "page" || (pageNeed !== undefined && pageNeed !== "none");
  const followTuple =
    paneDocument && shownRow?.document
      ? JSON.stringify([shownRow.id, shownRow.document, paneDocument])
      : null;
  const eligible = needsDocument && shownRow?.document !== paneDocument;
  const latestFollowTuple = useRef<string | null>(null);
  latestFollowTuple.current = eligible ? followTuple : null;
  const follow = useRef({ tuple: null as string | null, attempted: false });
  useEffect(() => {
    // Switching away and back starts a fresh visit, even for a previously settled tuple.
    if (follow.current.tuple !== followTuple)
      follow.current = { tuple: followTuple, attempted: false };
    const visit = follow.current;
    if (!eligible || !followTuple || !paneDocument || !shownRow || visit.attempted) return;
    const { id, document } = shownRow;
    const current = () =>
      follow.current === visit &&
      latestFollowTuple.current === followTuple &&
      placeOf(router.state.location.searchStr) === id;
    visit.attempted = true;
    void serial(async () => {
      const row = rowOf(id);
      if (!row || row.document !== document || !current()) {
        visit.attempted = false;
        return;
      }
      // A Pod whose field table has not arrived yet owns every field here: none rides along.
      const registered = registeredPlace(row.route);
      const known = placeFieldsOf(row.route, registered) !== null;
      const owned = documentFields(row.route, registered);
      const fields = known
        ? Object.fromEntries(Object.entries(row.fields).filter(([name]) => !owned.includes(name)))
        : {};
      return opened(row.route, { document: paneDocument, fields, work: null });
    })
      .then(async (next) => {
        const live = next?.row && rowOf(next.row.id);
        if (!next) return;
        if (live?.document !== paneDocument || !current()) {
          visit.attempted = false;
          return;
        }
        await navigate(live, { replace: true, places: next.places }).landing;
      })
      .catch((error) => {
        if (current()) fail(error);
      });
  }, [eligible, followTuple, paneDocument, shownRow, pageOpening.roster]);

  // Pea's open, made in the host; the window showing its conversation follows it to the Place.
  const realThread = Boolean(thread) && knowsThread(snapshot, thread);
  /** How many of Pea's opens this window has followed: each reveals a folded tools pane. */
  const [peaOpens, setPeaOpens] = useState(0);
  const onOpen = useCallback(
    (event: RouteViewOpenIntent) => {
      if (
        event.type !== "route-view-open" ||
        !routeViewOpenedSchema.safeParse({
          thread: event.thread,
          place: event.place,
          facing: event.facing,
        }).success ||
        event.thread !== router.state.location.search.thread
      )
        return;
      void serial(async () => {
        const row = rowOf(event.place);
        if (!row) throw new Refused(CLOSED);
        return navigate(row, { facing: event.facing });
      })
        .then(({ landing }) => landing)
        .then(() => setPeaOpens((n) => n + 1))
        .catch(fail);
    },
    [router, thread, remote, surface],
  );
  useHostEvents(realThread && remote, onOpen);

  // The shown Place names the document this window works on.
  const targeted = useKernelRouteTarget(
    { needs: "document" },
    appAtomRegistry,
    undefined,
    carry.target ?? null,
  );

  return {
    open,
    peaOpens,
    closedWork,
    // A Work press shows this window's Place holding that Work, moved onto the resumed document;
    // else it opens one at the resumed url. The selected `?thread` stays selected.
    work: async (
      owner: string,
      workRoute: string,
      resumed?: Resumed,
      closed?: ClosedWork,
    ): Promise<Landing> => {
      try {
        const { row, places } = await serial(async () => {
          const saved = stream().rows.findLast((row) =>
            resumed ? holdsWork(row, workRoute, resumed) : !remote && row.route === workRoute,
          );
          const search = new URL(resumed?.url ?? "/", "http://tab.invalid").searchParams;
          // A matched Place takes only the Work's document; its fields are its own.
          const document = linkDocument(search);
          if (saved) {
            if (!document || document === saved.document) return { row: saved, places: undefined };
            const result = await commit({
              kind: "retarget-place",
              reads: {},
              id: saved.id,
              document,
              at: now(),
            });
            await streamReaches(result.bases.Places);
            return { row: rowOf(saved.id), places: result.bases.Places };
          }
          return await opened(workRoute, openerAt(workRoute, search));
        });
        if (!row) throw new Refused(CLOSED);
        setClosedWork(
          closed
            ? { ...closed, thread: owner, reason: resumed?.reason ?? null, place: row.id }
            : null,
        );
        const { landing, rendered } = navigate(row, { places });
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
    // Send supplies the shown Place as session context: its subject reader's link, else its row's.
    workLink: () =>
      shownRow
        ? (subjectState(
            shownRow.route,
            Object.fromEntries(placeSearch(shownRow, registeredPlace(shownRow.route))),
          ).link ??
          linkOf(shownRow) ??
          undefined)
        : undefined,
    route,
    tabs,
    active: shownRow ? { id: shownRow.id } : null,
    /** A Place route with no Place to draw yet: an opener the host has not answered. */
    opening: route !== null && view.kind === "opening",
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
    showPlace: async (id: string, revision: Basis, current: () => boolean) => {
      const signal = AbortSignal.timeout(READING_DEADLINE_MS);
      await streamReaches(revision, signal);
      if (signal.aborted) {
        console.warn("The Places stream did not reach the opened Place's revision.", id);
        return;
      }
      const row = rowOf(id);
      if (row && current()) await navigate(row).landing.catch(fail);
    },
    select: (tab: Place) => select(tab).catch(stayed),
    /** Place `id`'s page port: its row's fields, its field changes sent as patches. */
    address: addressFor,
    /** A field change on the shown Place (the stage strip). */
    patch: async (fields: FieldPatch): Promise<Landing> => {
      if (!shownRow) return { kind: "stayed", reason: "unchanged" };
      try {
        const result = await patch(shownRow.id, fields);
        return await land({ places: result.bases.Places });
      } catch (error) {
        return stayed(error);
      }
    },
    write: (search: URLSearchParams) => write(search).catch(stayed),
    /**
     * Move a Place onto document `key`: the shown Place, or `tab`. The host resets what the old
     * document owned. The page redraws from the moved row: a move never navigates.
     */
    retarget: async (tab: Place | null, key: string | null): Promise<Landing> => {
      try {
        const document = key === null ? null : documentKeySchema.safeParse(key).data;
        if (document === undefined || (key !== null && parseTarget(key) === null))
          throw Error(`Not a document key: ${key}`);
        const { landing } = await serial(async () => {
          const id = tab?.id ?? shownRow?.id;
          if (id === undefined) {
            // No Place is shown: the window's own document pick, on a page that is no Place.
            const at = router.history.location;
            const query = new URLSearchParams(at.search);
            if (key) query.set("target", key);
            else query.delete("target");
            return {
              landing: land(
                { href: drawnHref(addressHref(at.pathname, query)), tab: null },
                () => void commitAddress(router, at.pathname, query, { state: { ...at.state } }),
              ),
            };
          }
          const row = rowOf(id);
          if (!row) throw new Refused(CLOSED);
          if (row.document === document)
            return { landing: Promise.resolve<Landing>({ kind: "stayed", reason: "unchanged" }) };
          if (document === null) throw new Refused("A Place cannot leave its document.");
          const result = await commit({
            kind: "retarget-place",
            reads: {},
            id,
            document,
            at: now(),
          });
          // Drawn once the stream covers the move; a Place closed meanwhile moved nowhere.
          const drawn = land({ places: result.bases.Places });
          return {
            landing: drawn.then(
              (landed): Landing =>
                landed.kind === "landed" && !rowOf(id)
                  ? { kind: "stayed", reason: "closed", message: CLOSED }
                  : landed,
            ),
          };
        });
        return await landing;
      } catch (error) {
        return stayed(error);
      }
    },
    chat: async (): Promise<Landing> => {
      try {
        return await navigate(null).landing;
      } catch (error) {
        return stayed(error);
      }
    },
    close: async (tab: Place): Promise<Landing> => {
      try {
        const { landing } = await serial(async () => {
          const rows = stream().rows;
          const index = rows.findIndex((row) => row.id === tab.id);
          if (index < 0) throw new Refused(CLOSED);
          const result = await commit({ kind: "close-place", reads: {}, id: tab.id });
          if (result.kind !== "place-closed")
            throw Error("The host did not return a closed Place.");
          const places = result.bases.Places;
          // Whether the closed Place is up is what this turn finds, not the press's.
          const up = () => shown.current.kind === "place" && shown.current.id === tab.id;
          if (!up()) return { landing: land({ places }) };
          await streamReaches(places);
          // A navigation while the close waited for its stream supersedes the close's draw.
          if (!up())
            return { landing: Promise.resolve<Landing>({ kind: "stayed", reason: "superseded" }) };
          const left = stream().rows;
          const next =
            left.find(({ id }) => id === result.next?.id) ?? left[Math.min(index, left.length - 1)];
          return { landing: navigate(next ?? null, { replace: true, places }).landing };
        });
        return await landing;
      } catch (error) {
        return stayed(error);
      }
    },
    duplicate: async (): Promise<Landing> => {
      if (!shownRow) return { kind: "stayed", reason: "unchanged" };
      const id = shownRow.id;
      try {
        const { row, places } = await serial(async () => {
          // The host copies the row as it holds it.
          const copy = crypto.randomUUID();
          const result = await commit({ kind: "duplicate-place", reads: {}, id, copy, at: now() });
          await streamReaches(result.bases.Places);
          return { row: rowOf(copy), places: result.bases.Places };
        });
        if (!row) throw new Refused(CLOSED);
        return await navigate(row, { places }).landing;
      } catch (error) {
        return stayed(error);
      }
    },
  };
}
