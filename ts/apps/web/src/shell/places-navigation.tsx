import {
  browserAddress,
  historyOf,
  addressHref,
  captureVisit,
  currentVisit,
  commitAddress,
  rawQuery,
  reloadAddress,
  VisitEnded,
  type Visit,
} from "#/route/address-transport";
import {
  documentKeySchema,
  documentFields,
  placeFieldsOf,
  linkDocument,
  openerOf,
  placePolicy,
  placeLink,
  placeSearch,
  placeValues,
  routeAddress,
  routeAt,
  routeOf,
  routeViewOpenedSchema,
  shellRefusalText,
  windowKeys,
  nameOf,
  type Carry,
  type LinkPage,
  type Place,
  type PlaceAct,
  type ShellActRefusal,
  type RouteFacing,
  type RouteKey,
  type RouteViewOpenIntent,
  type NavigationReceipt,
} from "@pe/agent-contracts";
import { compareBasis, type Basis } from "@pe/runtime/basis";
import { peErrorSchema } from "@pe/host-contracts/pe-api";
import { navigationReceiptSchema } from "@pe/agent-contracts";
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
import { reportNavigation } from "#/host/diagnostics";
import { peReadings, READING_DEADLINE_MS, useHostEvents } from "#/host/resource-stream";
import { useSurfaceHost } from "#/navigation/surface-host";
import { publicRoutes } from "#/route/route-discovery";
import { parseTarget } from "#/route/target-codec";
import { useRouteViewBridge } from "#/route/view-bridge";
import type { ClosedWork, Resumed } from "#/workbench/thread-work";
import type { createShellKernel, PlacePublication, ShellFrame } from "./kernel";
import { useKernel, useKernelRouteTarget } from "./kernel-scope";
import { appAtomRegistry } from "./owner";
import { withView, type AdmittedAddressPort, type FieldPatch } from "./typed-address";
import { registeredPlace } from "./places";
import {
  repairAddress,
  repairClosedPlace,
  watchPlaceHistory,
} from "@pe/web-kernel/shell/browser-address";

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

export const sendHostPlace: Parameters<typeof createShellKernel>[0]["sendPlace"] = (body, signal) =>
  peClient.call("places.put", { body }, { signal });
export const readHostPlaceTicket = async (signal: AbortSignal) => {
  const { hostStart, ticket } = await peClient.call("places.get", {}, { signal });
  return { hostStart, ticket };
};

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

const CLOSED = shellRefusalText("missing");
const TIMED_OUT = "The app took too long to load your tabs.";
type OpenReceipt = { id: string; revision: Basis };
type OpenAct = Extract<PlaceAct, { kind: "open-place" }>;
type OpenRetry = OpenReceipt | OpenAct;

class PlaceTimeout extends Error {
  constructor(readonly retry?: OpenRetry) {
    super(TIMED_OUT);
  }
}

function beforeDeadline<T>(request: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const timeout = () => reject(new PlaceTimeout());
    signal.addEventListener("abort", timeout, { once: true });
    void request.then(resolve, reject).finally(() => signal.removeEventListener("abort", timeout));
  });
}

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
type Outcome = { href?: string; tab?: string | null; left?: string; places?: Basis };
type Drawn = { href: string; tab: string | null; places: Basis | undefined };
const reached = (outcome: Outcome, at: Drawn) =>
  (outcome.href === undefined || (outcome.href === at.href && outcome.tab === at.tab)) &&
  (outcome.left === undefined ||
    placeOf(new URL(at.href, "http://app.invalid").search) !== outcome.left) &&
  (outcome.places === undefined ||
    (at.places !== undefined && compareBasis(at.places, outcome.places) >= 0));

/** The host refused a Places act. */
class Refused extends Error {
  constructor(
    message: string,
    readonly code: ShellActRefusal["reason"] = "missing",
  ) {
    super(message);
  }
}

class OpenUnconfirmed extends Refused {
  constructor(code: ShellActRefusal["reason"]) {
    super("Couldn't confirm this opened.", code);
  }
}

const refusalOf = (error: unknown) => {
  if (error instanceof Refused) return error.code;
  if (error instanceof PlaceTimeout) return "timeout";
  const problem = error instanceof Error && "problem" in error ? error.problem : null;
  return peErrorSchema.safeParse(problem).data?.error.code ?? "failed";
};
type Source = NavigationReceipt["source"];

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
  if (!read.ok) throw new Refused(read.error, "invalid-place-link");
  return read.opener;
}

/** Reuse a Place only when it owns the same Work key. */
function holdsWork(row: Place, route: string, resumed: Resumed): boolean {
  const key = resumed.key;
  if (row.route !== route || !key) return false;
  if (key.binding === "workspace") return row.work === key.work;
  return row.work === null && parseTarget(row.document ?? undefined) === key.target;
}

/** The route a Place shows at `pathname`, when the route admits tool tabs. */
const tabRouteAt = (pathname: string) => {
  const route = publicRoutes.byAddress(pathname)?.manifest.key ?? routeAt(pathname);
  return route && placePolicy(route) !== "none" ? route : null;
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
  const keyOf = (at: { href: string; state: { __TSR_key?: string } }) =>
    at.state.__TSR_key ?? at.href;
  const entryKey = keyOf(location);
  const [failure, setFailure] = useState<{
    entry: string;
    message: string;
    retry?: () => void;
    retryLabel: string;
    visit?: Visit;
  } | null>(null);
  const fail = (error: unknown, entry = entryKey, retry?: () => void, visit?: Visit) => {
    if (keyOf(router.state.location) !== entry || (visit && !visit.current())) return;
    setFailure({
      entry,
      visit,
      message: error instanceof Error ? error.message : String(error),
      retryLabel: error instanceof OpenUnconfirmed ? "Open again" : "Try again",
      retry:
        error instanceof PlaceTimeout || (retry && error instanceof OpenUnconfirmed)
          ? () => {
              if (visit && !visit.current()) return;
              setFailure(null);
              if (remote) peReadings.dirty({ kind: "shell" }, "subject");
              if (retry) retry();
              else reloadAddress(visit ?? captureVisit(historyOf(router)));
            }
          : undefined,
    });
    if (error instanceof PlaceTimeout && remote) peReadings.dirty({ kind: "shell" }, "subject");
  };
  const problem =
    failure?.entry === entryKey && (failure.visit?.current() ?? true) ? failure : null;
  const receipt = (
    source: Source,
    destination: string | null,
    history: NavigationReceipt["history"],
    place: string | null,
    refusal: string | null = null,
  ) => {
    if (remote)
      reportNavigation({
        source,
        destination: destination ? routeOf(destination) : null,
        history,
        place,
        refusal:
          navigationReceiptSchema.shape.refusal.safeParse(refusal).data ??
          (refusal ? "failed" : null),
      });
  };
  const traversal = useRef<{ entry: string; action: "back" | "forward" } | null>(null);
  const historyVisit = useRef<{ entry: string; visit: Visit } | null>(null);
  const closingVisit = useRef(false);
  useLayoutEffect(() => {
    const claim = () => {
      historyVisit.current = {
        entry: keyOf(historyOf(router).location),
        visit: currentVisit(historyOf(router)),
      };
    };
    claim();
    return historyOf(router).subscribe(({ action, location }) => {
      claim();
      const direction =
        action.type === "GO"
          ? Math.sign(action.index)
          : action.type === "BACK"
            ? -1
            : action.type === "FORWARD"
              ? 1
              : 0;
      traversal.current = direction
        ? { entry: keyOf(location), action: direction < 0 ? "back" : "forward" }
        : null;
    });
  }, [router]);

  /** The window reads Places only from the stream; a host answer is "committed at" or "refused". */
  const stream = () => {
    const latest = frame.read(frame.view());
    const places = latest?.cut?.Places;
    return { rows: latest?.places ?? [], basis: places?.basis };
  };
  const rowOf = (id: string) => stream().rows.find((row) => row.id === id) ?? null;
  /** Settles once the stream's Places basis reaches `basis`. */
  const waitForPlaces = (
    covered: () => boolean,
    signal = AbortSignal.timeout(READING_DEADLINE_MS),
  ) =>
    new Promise<void>((resolve, reject) => {
      if (covered()) return resolve();
      if (signal.aborted) return reject(new PlaceTimeout());
      const finish = () => {
        stop();
        signal.removeEventListener("abort", finish);
        if (signal.aborted) reject(new PlaceTimeout());
        else resolve();
      };
      const stop = frame.subscribe(() => {
        if (covered()) finish();
      });
      signal.addEventListener("abort", finish, { once: true });
    });
  const streamReaches = (basis: Basis, signal?: AbortSignal) =>
    waitForPlaces(() => {
      const at = stream().basis;
      return at !== undefined && compareBasis(at, basis) >= 0;
    }, signal);
  /** The Places basis the stream must reach before the next act: the last commit's. */
  const floor = useRef<Basis | null>(null);
  /** One act in flight, each built at its turn from the stream once it covers the last commit. */
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const serial = <T,>(turn: () => Promise<T>, retry = false): Promise<T> => {
    const next = queue.current.then(async () => {
      if (!retry && floor.current) await streamReaches(floor.current);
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
  /** Send `act`. The host holds it through a Save As; a commit raises the floor to its bases. */
  const commit = async (act: PlaceAct) => {
    const signal = AbortSignal.timeout(READING_DEADLINE_MS);
    const result = await beforeDeadline(
      root.actPlace(act, act.kind === "open-place" ? undefined : signal),
      signal,
    );
    if (result.kind === "refused")
      throw new Refused(shellRefusalText(result.reason), result.reason);
    if (!floor.current || compareBasis(result.bases.Places, floor.current) > 0)
      floor.current = result.bases.Places;
    if (keyOf(router.state.location) === entryKey) setFailure(null);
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
    visit: Visit,
    retry?: OpenRetry,
  ): Promise<{ row: Place | null; places: Basis }> => {
    const { document, work, fields } = opening(route, opener);
    return openDestination(
      { route, document, work, ...(Object.keys(fields).length && { fields }) },
      visit,
      retry,
    );
  };
  const openDestination = async (
    destination: OpenAct["destination"],
    visit: Visit,
    retry?: OpenRetry,
  ) => {
    if (retry && "revision" in retry) return readOpened(retry);
    const readTicket = () => {
      const signal = AbortSignal.timeout(READING_DEADLINE_MS);
      return visit(() => beforeDeadline(root.placeTicket(signal), signal));
    };
    const act: OpenAct = retry ?? {
      kind: "open-place",
      reads: {},
      requestId: crypto.randomUUID(),
      destination,
      ...(await readTicket()),
    };
    const send = (request: OpenAct) =>
      visit(() => commit(request)).catch((error: unknown) => {
        if (error instanceof Refused) throw error;
        throw new PlaceTimeout(request);
      });
    const result = await send(act).catch(async (error: unknown) => {
      if (!(error instanceof Refused)) throw error;
      if (error.code === "open-forgotten" || (retry && error.code === "open-expired"))
        throw new OpenUnconfirmed(error.code);
      if (error.code !== "open-expired") throw error;
      // This first send was definitively refused. Renew its ticket while keeping its UUID.
      const renewed = await readTicket().catch((failure: unknown) => {
        if (failure instanceof VisitEnded) throw failure;
        throw new OpenUnconfirmed("open-expired");
      });
      return send({ ...act, ...renewed }).catch((failure: unknown) => {
        if (
          failure instanceof Refused &&
          (failure.code === "open-expired" || failure.code === "open-forgotten")
        )
          throw new OpenUnconfirmed(failure.code);
        throw failure;
      });
    });
    if (result.kind !== "place-saved") throw Error("The host did not return an opened Place.");
    return readOpened({ id: result.place.id, revision: result.bases.Places });
  };
  const readOpened = async (opened: OpenReceipt) => {
    await streamReaches(opened.revision).catch(() => {
      throw new PlaceTimeout(opened);
    });
    return { row: rowOf(opened.id), places: opened.revision };
  };

  // ---- What the window shows. Set at entry so this commit reads it.
  const shown = useRef<Shown>({ kind: "none" });
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const show = (next: Shown) => {
    shown.current = next;
    redraw();
  };
  const entered = useRef<string | null>(null);

  /** The href the router draws for history text `raw`, normalized as history normalizes a write. */
  const drawnHref = (raw: string) => {
    const { pathname, search, hash } = new URL(raw, browserAddress().href);
    return router.parseLocation({
      ...historyOf(router).location,
      href: raw,
      pathname,
      search,
      hash,
    }).href;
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
  const enter = (visit: Visit, at: typeof location, retry?: OpenRetry) => {
    if (!visit.current()) return;
    const key = keyOf(at);
    const firstEntry = entered.current === null;
    entered.current = key;
    const route = tabRouteAt(at.pathname);
    const direction = traversal.current?.entry === key ? traversal.current.action : null;
    const source = direction
      ? closingVisit.current
        ? "close"
        : "history"
      : !firstEntry && at.state.pePlaceSource === "link"
        ? "link"
        : "address";
    closingVisit.current = false;
    const query = rawQuery(router);
    const id = query.get("place");
    const live = id ? rowOf(id) : null;
    if (live?.route === route) {
      if (firstEntry || direction || at.state.pePlaceSource !== "internal")
        receipt(source, live.route, direction ?? (source === "link" ? "push" : "none"), live.id);
      return show({ kind: "place", id: live.id });
    }
    // A live Place under another route's path is shown at its own route's address.
    if (live) {
      show({ kind: "opening" });
      return repairAddress(historyOf(router), (current) => {
        const row = rowOf(live.id);
        const query = new URLSearchParams(current.search);
        if (!row || !visit.current() || query.get("place") !== live.id) return;
        const { pathname, query: own } = addressOf(row, query);
        return {
          href: addressHref(pathname, own),
          state: { ...current.state, pePlaceSource: "internal" },
          ignoreBlocker: true,
          applied: () => receipt(source, row.route, direction ?? "replace", row.id),
        };
      });
    }
    // A native ribbon open can reach this pane ahead of the host stream that owns its row.
    if (id && surface === "revit-pane" && !direction) {
      show({ kind: "opening" });
      void waitForPlaces(() => rowOf(id) !== null)
        .then(() => {
          enter(visit, at);
        })
        .catch((error: unknown) => {
          if (!visit.current()) return;
          show({ kind: "none" });
          receipt("pane", route, "none", null, refusalOf(error));
          fail(error, key, () => enter(visit, at), visit);
        });
      return;
    }
    if (id) {
      show({ kind: "none" });
      receipt(source, route, direction ?? "replace", null, "missing");
      repairPlace(id, "recover");
      return;
    }
    if (!route) {
      if (direction) receipt(source, routeAt(at.pathname), direction, null);
      return show({ kind: "none" });
    }
    show({ kind: "opening" });
    void serial(async () => {
      const opener = openerAt(
        route,
        new URLSearchParams([...query].filter(([name]) => !kept.has(name))),
      );
      return (await opened(route, opener, visit, retry)).row;
    }, !!retry)
      .then((row) =>
        visit(() => {
          if (!row) throw new Refused(CLOSED);
          // The opener's entry becomes the Place's: a reload or Back shows it, never reopens.
          const { pathname, query } = addressOf(row, rawQuery(router));
          show({ kind: "place", id: row.id });
          receipt(source, row.route, direction ?? (source === "link" ? "push" : "replace"), row.id);
          void commitAddress(visit, router, pathname, query, {
            state: { ...router.state.location.state, pePlaceSource: "internal" },
            replace: true,
            ignoreBlocker: true,
          });
        }),
      )
      .catch((error: unknown) => {
        if (error instanceof VisitEnded || !visit.current() || entered.current !== key) return;
        show({ kind: "none" });
        receipt(source, route, "none", null, refusalOf(error));
        fail(
          error,
          key,
          () => {
            enter(visit, at, error instanceof PlaceTimeout ? error.retry : undefined);
          },
          visit,
        );
      });
  };
  const addressed = placeOf(location.searchStr);
  const addressedRow = tabs.find((tab) => tab.id === addressed);
  useEffect(() => {
    if (!ready || entered.current === entryKey || problem?.retry) return;
    const origin = historyVisit.current;
    if (origin?.entry === entryKey) enter(origin.visit, location);
  }, [location.href, entryKey, ready, problem]);
  useEffect(() => {
    if (ready || (!route && !addressed)) return;
    const origin = historyVisit.current;
    if (origin?.entry !== entryKey) return;
    const timer = setTimeout(
      () => fail(new PlaceTimeout(), entryKey, undefined, origin.visit),
      READING_DEADLINE_MS,
    );
    return () => clearTimeout(timer);
  }, [entryKey, ready, route, addressed]);

  useLayoutEffect(
    () =>
      watchPlaceHistory(historyOf(router), {
        available: (id) => {
          const latest = frame.read(frame.view());
          return latest?.ready ? latest.places.some((tab) => tab.id === id) : undefined;
        },
        skipped: (href, direction) =>
          receipt(
            "history",
            tabRouteAt(new URL(href, browserAddress().href).pathname),
            direction,
            null,
            "missing",
          ),
        exhausted: (id) => repairPlace(id, "replace", true),
      }),
    [router, frame],
  );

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
  const land = (outcome: Outcome, write?: () => void, visit?: Visit) =>
    new Promise<Landing>((settle) => {
      const at = drawn.current;
      if (!at || !reached(outcome, at)) {
        const waiter = {
          ...outcome,
          settle: (landing: Landing) => {
            clearTimeout(timer);
            settle(landing);
          },
        };
        const timer = setTimeout(() => {
          waiters.current = waiters.current.filter((other) => other !== waiter);
          settle(stayed(new PlaceTimeout(), visit));
        }, READING_DEADLINE_MS);
        waiters.current.push(waiter);
      } else if (outcome.places) settle({ kind: "landed", href: at.href, places: at.places! });
      else settle({ kind: "stayed", reason: "unchanged" });
      write?.();
    });
  const stayed = (error: unknown, visit?: Visit): Landing => {
    if (error instanceof VisitEnded || (visit && !visit.current()))
      return { kind: "stayed", reason: "superseded" };
    fail(error, entryKey, undefined, visit);
    return {
      kind: "stayed",
      reason: error instanceof Refused ? "refused" : "failed",
      message: error instanceof Error ? error.message : String(error),
    };
  };

  function carryWindow(at: URLSearchParams) {
    const keep = new URLSearchParams();
    for (const key of ["thread", "fixture"]) {
      const value = at.get(key);
      if (value) keep.set(key, value);
    }
    if (surface === "tray") keep.set("shell", "tray");
    return keep;
  }

  /** Show Place `row` (or Pea's page, for null): a new entry. Every move keeps the `?thread`. */
  const navigate = (
    visit: Visit,
    row: Place | null,
    {
      replace = false,
      places,
      facing,
      source,
    }: { replace?: boolean; places?: Basis; facing?: RouteFacing; source?: Source } = {},
  ) => {
    if (!visit.current()) throw new VisitEnded();
    const keep = carryWindow(rawQuery(router));
    // The one window key a navigation may set: Pea's open on a face (route-view `facing`).
    if (facing) keep.set("facing", facing);
    const { pathname, query } = row
      ? addressOf(row, keep)
      : { pathname: String(routeAddress("chat").path), query: keep };
    const href = drawnHref(addressHref(pathname, query));
    const action = href === router.state.location.href ? "none" : replace ? "replace" : "push";
    let rendered: Promise<unknown> = Promise.resolve();
    const landing = land(
      { href, tab: row?.id ?? null, places },
      () => {
        rendered = commitAddress(visit, router, pathname, query, {
          state: { ...router.state.location.state, pePlaceSource: "internal" },
          replace,
        });
      },
      visit,
    );
    if (source)
      void landing.then((landed) =>
        receipt(
          source,
          row?.route ?? "chat",
          action,
          row?.id ?? null,
          landed.kind === "stayed" && landed.reason !== "unchanged" ? landed.reason : null,
        ),
      );
    return { landing, rendered };
  };

  useEffect(() => {
    const up = shown.current;
    if (!ready || up.kind !== "place" || addressed !== up.id || addressedRow) return;
    // A close in this window or another removes the same host row.
    shown.current = { kind: "none" };
    repairPlace(up.id, "back", true);
  }, [ready, addressed, addressedRow, tabs]);

  function repairPlace(id: string, direction: "back" | "recover" | "replace", close = false) {
    repairClosedPlace(
      historyOf(router),
      id,
      direction,
      (at) => {
        const missing = () => !rowOf(id);
        if (!missing()) return;
        const keep = carryWindow(new URLSearchParams(at.search));
        const row = close ? stream().rows.at(-1) : undefined;
        const { pathname, query } = row
          ? addressOf(row, keep)
          : { pathname: String(routeAddress("chat").path), query: keep };
        return {
          href: addressHref(pathname, query),
          state: { ...at.state, pePlaceSource: "internal" },
          ignoreBlocker: close,
          current: missing,
          applied: () => {
            closingVisit.current = false;
            if (close) receipt("close", row?.route ?? "chat", "replace", row?.id ?? null);
          },
        };
      },
      close
        ? () => {
            closingVisit.current = true;
          }
        : undefined,
    );
  }

  const showPlace = async (visit: Visit, id: string, revision: Basis, current: () => boolean) => {
    if (!visit.current()) return;
    try {
      await streamReaches(revision);
      if (!current() || !visit.current()) return;
      const row = rowOf(id);
      if (!row) throw new Refused(CLOSED);
      setFailure(null);
      await navigate(visit, row, { source: "page" }).landing;
    } catch (error) {
      if (error instanceof VisitEnded || !current()) return;
      receipt("page", null, "none", null, refusalOf(error));
      fail(error, entryKey, () => void showPlace(visit, id, revision, current), visit);
    }
  };
  const select = async (visit: Visit, tab: Place) => {
    const { landing } = await serial(async () => {
      const row = rowOf(tab.id);
      if (!row) throw new Refused(CLOSED);
      return { landing: navigate(visit, row, { source: "select" }).landing };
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
  const write = (visit: Visit, search: URLSearchParams) =>
    visit(() => {
      const at = historyOf(router).location;
      const query = withView(new URLSearchParams(at.search), search);
      return land(
        { href: drawnHref(addressHref(at.pathname, query)), tab: shownRow?.id ?? null },
        () =>
          void commitAddress(visit, router, at.pathname, query, {
            state: { ...at.state },
            replace: true,
            ignoreBlocker: true,
          }),
        visit,
      );
    });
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
      const here = new URLSearchParams(historyOf(router).location.search);
      const fixture = here.get("fixture");
      if (fixture) search.set("fixture", fixture);
      if (placeOf(historyOf(router).location.search) !== id) return search;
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
      view: (search, visit = captureVisit(historyOf(router))) =>
        void verbs.current.write(visit, search),
      subscribe(listener) {
        let last = read().toString();
        const changed = () => {
          const next = read().toString();
          if (next === last) return;
          last = next;
          listener();
        };
        listeners.add(listener);
        const stops = [frame.subscribe(changed), historyOf(router).subscribe(changed)];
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
    visit: Visit,
    targetRoute: R,
    page?: LinkPage<R>,
    explicit?: Pick<Carry, "target" | "work">,
    source: Source = "typed",
    retry?: OpenRetry,
  ): Promise<Landing> => {
    if (placePolicy(targetRoute) === "none") {
      const message = "This screen opens outside the tool tabs.";
      fail(message);
      return { kind: "stayed", reason: "refused", message };
    }
    try {
      const at = routeAddress(targetRoute);
      const { landing } = await serial(async () => {
        // A Page never borrows this window's document: it opens on the one its link names, else on
        // its opening (ADR 0062 rules 1 and 5).
        const binding =
          explicit ?? (targetRoute === "page" ? {} : { target: carry.target, work: carry.work });
        const opener = openerAt(
          targetRoute,
          new URL(at.link(page, binding, { explicit: true }), "http://tab.invalid").searchParams,
        );
        const { row, places } = await opened(targetRoute, opener, visit, retry);
        if (!row) throw new Refused(CLOSED);
        return { landing: navigate(visit, row, { places, source }).landing };
      }, !!retry);
      return await landing;
    } catch (error) {
      if (error instanceof VisitEnded) return { kind: "stayed", reason: "superseded" };
      receipt(source, targetRoute, "none", null, refusalOf(error));
      if (error instanceof PlaceTimeout || error instanceof OpenUnconfirmed) {
        fail(
          error,
          entryKey,
          () => {
            void open(
              visit,
              targetRoute,
              page,
              explicit,
              source,
              error instanceof PlaceTimeout ? error.retry : undefined,
            );
          },
          visit,
        );
        return {
          kind: "stayed",
          reason: error instanceof Refused ? "refused" : "failed",
          message: error.message,
        };
      }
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
    const navigationVisit = historyVisit.current?.visit;
    if (
      !navigationVisit?.current() ||
      !eligible ||
      !followTuple ||
      !paneDocument ||
      !shownRow ||
      visit.attempted
    )
      return;
    const { id, document } = shownRow;
    const current = () =>
      follow.current === visit &&
      latestFollowTuple.current === followTuple &&
      placeOf(router.state.location.searchStr) === id;
    visit.attempted = true;
    const run = (retry?: OpenRetry) =>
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
        return opened(
          row.route,
          { document: paneDocument, fields, work: null },
          navigationVisit,
          retry,
        );
      }, !!retry)
        .then(async (next) => {
          const live = next?.row && rowOf(next.row.id);
          if (!next) return;
          if (live?.document !== paneDocument || !current()) {
            visit.attempted = false;
            return;
          }
          await navigate(navigationVisit, live, {
            replace: true,
            places: next.places,
            source: "pane",
          }).landing;
        })
        .catch((error) => {
          if (!(error instanceof VisitEnded) && current())
            fail(
              error,
              entryKey,
              () => run(error instanceof PlaceTimeout ? error.retry : undefined),
              navigationVisit,
            );
        });
    run();
  }, [eligible, followTuple, paneDocument, shownRow, pageOpening.roster]);

  // Pea's open, made in the host; the window showing its conversation follows it to the Place.
  const realThread = Boolean(thread) && knowsThread(snapshot, thread);
  /** How many of Pea's opens this window has followed: each reveals a folded tools pane. */
  const [peaOpens, setPeaOpens] = useState(0);
  const followPeaOpen = (visit: Visit, event: RouteViewOpenIntent, entry: string) => {
    void serial(async () => {
      await waitForPlaces(() => rowOf(event.place) !== null);
      const row = rowOf(event.place);
      if (!row) throw new Refused(CLOSED);
      return navigate(visit, row, { facing: event.facing, source: "pea" });
    })
      .then((move) => move.landing)
      .then((landed) => {
        if (landed.kind === "landed" || landed.reason === "unchanged") setPeaOpens((n) => n + 1);
      })
      .catch((error) => {
        if (error instanceof VisitEnded || !visit.current()) return;
        receipt("pea", event.route, "none", null, refusalOf(error));
        fail(error, entry, () => followPeaOpen(visit, event, entry), visit);
      });
  };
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
      followPeaOpen(captureVisit(historyOf(router)), event, keyOf(router.state.location));
    },
    [router, thread, remote, surface],
  );
  useHostEvents(realThread && remote, onOpen);

  // The shown Place names the document this window works on.
  const duplicate = async (visit: Visit, id: string, retry?: OpenRetry): Promise<Landing> => {
    try {
      const { row, places } = await serial(
        () => openDestination({ copyOf: id }, visit, retry),
        !!retry,
      );
      if (!row) throw new Refused(CLOSED);
      return await navigate(visit, row, { places, source: "duplicate" }).landing;
    } catch (error) {
      if (error instanceof VisitEnded) return { kind: "stayed", reason: "superseded" };
      if (error instanceof PlaceTimeout || error instanceof OpenUnconfirmed) {
        fail(
          error,
          entryKey,
          () => void duplicate(visit, id, error instanceof PlaceTimeout ? error.retry : undefined),
          visit,
        );
        return { kind: "stayed", reason: "failed", message: error.message };
      }
      return stayed(error);
    }
  };
  const targeted = useKernelRouteTarget(
    { needs: "document" },
    appAtomRegistry,
    undefined,
    carry.target ?? null,
  );

  const work = async (
    visit: Visit,
    owner: string,
    workRoute: string,
    resumed?: Resumed,
    closed?: ClosedWork,
    retry?: OpenRetry,
  ): Promise<Landing> => {
    if (!visit.current()) return { kind: "stayed", reason: "superseded" };
    try {
      const { row, places } = await serial(async () => {
        if (!visit.current()) throw new VisitEnded();
        const saved = stream().rows.findLast((row) =>
          resumed ? holdsWork(row, workRoute, resumed) : !remote && row.route === workRoute,
        );
        const search = new URL(resumed?.url ?? "/", "http://tab.invalid").searchParams;
        // A matched Place takes only the Work's document; its fields are its own.
        const document = linkDocument(search);
        if (saved && !retry) {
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
        return await opened(workRoute, openerAt(workRoute, search), visit, retry);
      }, !!retry);
      if (!visit.current()) throw new VisitEnded();
      if (!row) throw new Refused(CLOSED);
      setClosedWork(
        closed
          ? { ...closed, thread: owner, reason: resumed?.reason ?? null, place: row.id }
          : null,
      );
      const { landing, rendered } = navigate(visit, row, { places, source: "work" });
      const landed = await landing;
      // The Work's pane is the route's, which draws after the shell's commit.
      void rendered.then(() =>
        focusQuiet(document.querySelector<HTMLElement>('[data-pane-id="end"]')),
      );
      return landed;
    } catch (error) {
      if (!visit.current()) return { kind: "stayed", reason: "superseded" };
      if (error instanceof PlaceTimeout || error instanceof OpenUnconfirmed) {
        fail(
          error,
          entryKey,
          () =>
            void work(
              visit,
              owner,
              workRoute,
              resumed,
              closed,
              error instanceof PlaceTimeout ? error.retry : undefined,
            ),
          visit,
        );
        return { kind: "stayed", reason: "failed", message: error.message };
      }
      return stayed(error);
    }
  };

  return {
    open,
    peaOpens,
    closedWork,
    // A Work press shows this window's Place holding that Work, moved onto the resumed document;
    // else it opens one at the resumed url. The selected `?thread` stays selected.
    work,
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
    canDuplicate: !!shownRow && placePolicy(shownRow.route) !== "singleton",
    /** A Place route with no Place to draw yet: an opener the host has not answered. */
    opening: route !== null && view.kind === "opening" && !problem,
    ready,
    target: carry.target,
    currentWork: carry.work,
    failure: problem?.message ?? error,
    retry: problem?.retry,
    retryLabel: problem?.retryLabel,
    document: {
      key: targeted.documentKey,
      title: targeted.documentTitle,
      bound:
        targeted.resolution.kind === "resolved" && targeted.resolution.target.kind === "document",
      closed: targeted.bindingLost !== null,
      busy: targeted.busy,
    },
    showPlace,
    select: (visit: Visit, tab: Place) => select(visit, tab).catch((error) => stayed(error, visit)),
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
    write: (visit: Visit, search: URLSearchParams) => write(visit, search).catch(stayed),
    /**
     * Move a Place onto document `key`: the shown Place, or `tab`. The host resets what the old
     * document owned. The page redraws from the moved row: a move never navigates.
     */
    retarget: async (visit: Visit, tab: Place | null, key: string | null): Promise<Landing> => {
      try {
        const document = key === null ? null : documentKeySchema.safeParse(key).data;
        if (document === undefined || (key !== null && parseTarget(key) === null))
          throw Error(`Not a document key: ${key}`);
        const { landing } = await serial(async () => {
          const id = tab?.id ?? shownRow?.id;
          if (id === undefined) {
            // No Place is shown: the window's own document pick, on a page that is no Place.
            return visit(() => {
              const at = historyOf(router).location;
              const query = new URLSearchParams(at.search);
              if (key) query.set("target", key);
              else query.delete("target");
              return {
                landing: land(
                  { href: drawnHref(addressHref(at.pathname, query)), tab: null },
                  () =>
                    void commitAddress(visit, router, at.pathname, query, {
                      state: { ...at.state },
                    }),
                  visit,
                ),
              };
            });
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
    chat: async (visit: Visit): Promise<Landing> => {
      try {
        return await navigate(visit, null, { source: "chat" }).landing;
      } catch (error) {
        return stayed(error);
      }
    },
    close: async (tab: Place): Promise<Landing> => {
      try {
        const { landing } = await serial(async () => {
          if (!rowOf(tab.id)) throw new Refused(CLOSED);
          const active = placeOf(historyOf(router).location.search) === tab.id;
          const result = await commit({ kind: "close-place", reads: {}, id: tab.id });
          if (result.kind !== "place-closed")
            throw Error("The host did not return a closed Place.");
          return {
            landing: land({ left: tab.id, places: result.bases.Places }).then((outcome) => {
              if (!active && outcome.kind === "landed") {
                const visible = placeOf(historyOf(router).location.search);
                receipt("close", tab.route, "none", visible);
              }
              return outcome;
            }),
          };
        });
        return await landing;
      } catch (error) {
        receipt("close", tab.route, "none", null, refusalOf(error));
        return stayed(error);
      }
    },
    duplicate: (visit: Visit) =>
      shownRow
        ? duplicate(visit, shownRow.id)
        : Promise.resolve<Landing>({ kind: "stayed", reason: "unchanged" }),
  };
}
