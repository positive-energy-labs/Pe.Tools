import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { z } from "zod";
import {
  applyPlaceIntent,
  documentKeySchema,
  focusSelectionSchema,
  jsonValue,
  openerOf,
  parseWorkKey,
  placeFieldsOf,
  placeLink,
  placePolicy,
  placeQuery,
  placeSearch,
  placesFileSchema,
  routeAddress,
  routeOf,
  shellRefusalText,
  type DocumentActTarget,
  type DocumentKey,
  type ExecutionTarget,
  type JsonValue,
  type NavigationReceipt,
  type OpenPlaceAct,
  type Place,
  type PlaceAct,
  type PlaceOpenTicket,
  type RouteKey,
  type RoutePage,
  type ShellActResult,
  type ShellBasis,
} from "@pe/host-contracts/agent";
import { routeManifest } from "@pe/host-contracts/agent/route-manifest";
import { compareBasis } from "@pe/runtime/basis";
import { fixtureName } from "@pe/web-kernel/shell/fixture-name";
import { subjectState } from "@pe/web-kernel/shell/subject";
import { peClient } from "#/host/pe-client";
import { useShellCut } from "#/navigation/notice-feed";
import {
  addressHref,
  captureVisit,
  commitAddress,
  historyOf,
  rawQuery,
  type Visit,
} from "#/route/url";
import type { HistoryAddressPort } from "#/work/history-rail";
import type { WorkBinding } from "#/work/use-work";
import { useDocuments } from "./documents";

export type Landing =
  | { kind: "landed"; href: string }
  | {
      kind: "stayed";
      reason: "refused" | "superseded" | "unchanged" | "closed";
      message?: string;
    };

export interface ClosedWorkNotice {
  readonly documentId: string;
  readonly document: string | null;
  readonly intent: string;
  readonly unfinished: number;
  readonly reason: string | null;
}

type Source = NavigationReceipt["source"];
type Destination = OpenPlaceAct["destination"];
/** What a caller names to open a Place: its document, its Work and its fields as values. */
interface Opener {
  readonly document?: DocumentKey | null;
  readonly work?: string | null;
  readonly fields?: Readonly<Record<string, JsonValue>>;
  readonly thread?: string;
}

const manifestByPath = new Map<string, (typeof routeManifest)[number]>(
  routeManifest.map((entry) => [entry.path, entry]),
);
const manifestByKey = new Map<string, (typeof routeManifest)[number]>(
  routeManifest.map((entry) => [entry.key, entry]),
);

function placePath(route: string): string | null {
  const builtin = routeOf(route);
  return builtin ? routeAddress(builtin).path : (manifestByKey.get(route)?.path ?? null);
}

/** A sendable link to Place `row`: its route and stored fields only. */
export function linkOf(row: Place): string | null {
  const path = placePath(row.route);
  return path ? placeLink(path, row) : null;
}

/* ── Place acts (ADR 0063 rule 3): every change is a host act that names a Place by id ───────── */

export type Acted =
  | { readonly kind: "saved"; readonly place: Place; readonly basis: ShellBasis }
  | { readonly kind: "closed" }
  | { readonly kind: "refused"; readonly reason: string; readonly message: string };

export interface PlacePorts {
  /** `places.put`: the host applies the act to the row as it stands. */
  readonly send: (act: PlaceAct) => Promise<ShellActResult>;
  /** `places.get`: the ticket one open is made under. */
  readonly ticket: () => Promise<PlaceOpenTicket>;
  /** The Places as this window last saw them. */
  readonly rows: () => readonly Place[];
  /** How many Save Ases this window has seen: the basis a field patch names. */
  readonly seenSaveAs: () => number;
  readonly now?: () => string;
}

const refused = (reason: string, message: string): Acted => ({ kind: "refused", reason, message });

/** The window's five verbs over the host's Places. The host record is the only store they write. */
function placeActs(ports: PlacePorts) {
  const now = ports.now ?? (() => new Date().toISOString());
  let tail: Promise<unknown> = Promise.resolve();
  /** Field moves land in the order they were made. */
  const inOrder = <T,>(run: () => Promise<T>) => {
    const next = tail.then(run, run);
    tail = next.catch(() => undefined);
    return next;
  };
  const settle = async (act: PlaceAct): Promise<Acted> => {
    const result = await ports.send(act);
    if (result.kind === "place-saved")
      return { kind: "saved", place: result.place, basis: result.bases };
    if (result.kind !== "refused") return { kind: "closed" };
    const text = shellRefusalText(result.reason);
    return refused(result.reason, "error" in result ? `${text} ${result.error}` : text);
  };
  const open = async (destination: Destination): Promise<Acted> => {
    const act = {
      kind: "open-place" as const,
      reads: {},
      requestId: crypto.randomUUID(),
      destination,
    };
    const first = await settle({ ...act, ...(await ports.ticket()) });
    // The host restarted between the ticket and the send: one renewed ticket, the same request.
    return first.kind === "refused" && first.reason === "open-expired"
      ? settle({ ...act, ...(await ports.ticket()) })
      : first;
  };
  const openAt = (route: string, { document = null, work = null, fields = {} }: Opener = {}) =>
    open({
      route,
      document,
      work,
      ...(Object.keys(fields).length ? { fields: { ...fields } } : {}),
    });
  return {
    open: openAt,
    /**
     * A link with fields is a one-shot opener (rule 4): the host shows the Place that holds them
     * or seeds one, and the address then names that Place. A link that names no document opens on
     * `fallback`, the document of the Place it was followed from.
     */
    follow(route: string, search: URLSearchParams, fallback: DocumentKey | null = null) {
      const read = openerOf(route, search);
      if (!read.ok)
        return Promise.resolve(
          refused("invalid-place-link", `${shellRefusalText("invalid-place-link")} ${read.error}`),
        );
      const { document, work, fields } = read.opener;
      return openAt(route, { document: document ?? fallback, work, fields });
    },
    duplicate: (id: string) => open({ copyOf: id }),
    /** A field change, saved while the Place is on the document the person saw it on. */
    patch: (id: string, patch: Readonly<Record<string, JsonValue>>) =>
      inOrder(async () => {
        const row = ports.rows().find((place) => place.id === id);
        if (!row) return refused("missing", shellRefusalText("missing"));
        return settle({
          kind: "patch-place",
          reads: {},
          id,
          on: row.document,
          basis: ports.seenSaveAs(),
          patch: { ...patch },
          at: now(),
        });
      }),
    retarget: (id: string, document: DocumentKey) =>
      inOrder(() => settle({ kind: "retarget-place", reads: {}, id, document, at: now() })),
    /** A close lands after every move made on the Place before it, never ahead of them. */
    close: (id: string) => inOrder(() => settle({ kind: "close-place", reads: {}, id })),
  };
}

/**
 * The Place to show once Place `id` is gone: its nearest neighbour in `order` (after it first,
 * then before it) that is still in `live`, the Places as they stand now, else any live Place.
 * `order` only says where `id` sat, and may be partial (a window that read its Places mid-load
 * knew only its own): a neighbour another window closed meanwhile is never chosen, and a Place
 * opened since is chosen before the bare route, whose opener would seed a new Place.
 */
function besideOf(id: string, order: readonly Place[], live: readonly Place[]): Place | null {
  const showable = (row: Place) => row.id !== id && placePath(row.route) !== null;
  const at = order.findIndex((row) => row.id === id);
  const near = at < 0 ? [] : [...order.slice(at + 1), ...order.slice(0, at).reverse()];
  return (
    near.flatMap((row) => live.filter((now) => now.id === row.id && showable(now)))[0] ??
    live.find(showable) ??
    null
  );
}

/* ── The window ──────────────────────────────────────────────────────────────── */

export interface ShellNavigationValue {
  readonly route: RouteKey | null;
  readonly tabs: readonly Place[];
  /** The Place the address names. */
  readonly active: Place | null;
  readonly canDuplicate: boolean;
  readonly failure: string | null;
  readonly peaOpens: number;
  readonly closedWork: ClosedWorkNotice | null;
  /** The shown Place's document and its one opening (`useDocuments`). */
  readonly document: {
    readonly key: DocumentKey | null;
    readonly title: string | null;
    readonly bound: boolean;
    readonly closed: boolean;
    readonly busy: boolean;
    readonly act: DocumentActTarget | null;
  };
  readonly open: (
    visit: Visit,
    route: string,
    opener?: Opener,
    source?: Source,
  ) => Promise<Landing>;
  readonly select: (visit: Visit, tab: Place) => Promise<Landing>;
  readonly close: (tab: Place) => Promise<Landing>;
  /** Move the shown Place onto `key`; with no Place shown, open the route there. */
  readonly retarget: (visit: Visit, key: DocumentKey) => Promise<Landing>;
  /** A field change on the shown Place: each name its value, `null` its default. */
  readonly patch: (fields: Readonly<Record<string, JsonValue>>) => Promise<Landing>;
  /** A window-key move (the desk, the face, a recorded point): never a save, never a Back step. */
  readonly write: (visit: Visit, query: URLSearchParams) => void;
  readonly duplicate: (visit: Visit) => Promise<Landing>;
  /** Show Place `id` once its row arrives; `"pea"` counts it as Pea's open (reveals the pane). */
  readonly showPlace: (visit: Visit, id: string, source?: "pea") => Promise<void>;
  readonly work: (
    visit: Visit,
    thread: string,
    route: string,
    resumed?: {
      readonly url?: string | null;
      readonly document?: string | null;
      readonly reason?: string | null;
    },
    closed?: Omit<ClosedWorkNotice, "reason">,
  ) => Promise<void>;
  readonly workLink: () => string | undefined;
}

const ShellNavigationContext = createContext<ShellNavigationValue | null>(null);

export const useShellNavigation = () => useContext(ShellNavigationContext);

const saveAsJournal = z.object({ saveAs: z.array(z.unknown()).default([]) });
/** A Place as an act left it, shown until the stream reaches that act (`basis`). */
type Echo = { readonly place: Place; readonly basis: ShellBasis };
type Fields = Readonly<Record<string, JsonValue>>;
/** A field change the host has not answered: shown over the row until it does. */
type Unanswered = { readonly seq: number; readonly id: string; readonly fields: Fields };
/** `row` with each change laid over it in the order it was made; a `null` clears its field. */
const withChanges = (row: Place, changes: readonly Unanswered[]): Place =>
  changes.reduce(
    (place, { id, fields }) =>
      id === place.id
        ? {
            ...place,
            fields: Object.fromEntries(
              Object.entries({ ...place.fields, ...fields }).filter(([, value]) => value !== null),
            ),
          }
        : place,
    row,
  );
const hasPlace = (route: string) => placeFieldsOf(route) !== null;

export function ShellNavigationProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const location = useRouterState({
    select: (state) => ({
      pathname: state.location.pathname,
      searchStr: state.location.searchStr,
      /** This history entry: every push or replace writes a new one. */
      entry: state.location.state.__TSR_key,
    }),
  });
  const cut = useShellCut();
  const documents = useDocuments();
  const [failure, setFailure] = useState<string | null>(null);
  const [peaOpens, setPeaOpens] = useState(0);
  const [closedWork, setClosedWork] = useState<ClosedWorkNotice | null>(null);
  const [echo, setEcho] = useState<Readonly<Record<string, Echo>>>({});
  const [unanswered, setUnanswered] = useState<readonly Unanswered[]>([]);
  const patches = useRef(0);
  /** A `?fixture=` window has no host: it applies the same acts to its own Places (ADR 0063). */
  const [local, setLocal] = useState<readonly Place[]>([]);

  const manifestEntry = manifestByPath.get(location.pathname);
  const route = manifestEntry ? (routeOf(manifestEntry.key) ?? null) : null;
  const search = useMemo(() => new URLSearchParams(location.searchStr), [location.searchStr]);
  const fixture = fixtureName(Object.fromEntries(search));
  const placeParam = search.get("place");
  const historyPoint = search.get("at");

  const frame = cut?.Places;
  const stream = useMemo(
    () =>
      frame?.outcome.kind === "success"
        ? (placesFileSchema.safeParse(frame.outcome.value).data?.places ?? null)
        : null,
    [frame],
  );
  const reached = frame?.basis;
  const tabs = useMemo<readonly Place[]>(() => {
    const answered = () => {
      if (fixture !== null) return local;
      const held = Object.values(echo).filter(
        (entry) => !reached || compareBasis(reached, entry.basis) < 0,
      );
      const rows = (stream ?? []).map(
        (row) => held.find((entry) => entry.place.id === row.id)?.place ?? row,
      );
      const added = held.filter((entry) => !rows.some((row) => row.id === entry.place.id));
      return [...rows, ...added.map((entry) => entry.place)];
    };
    return unanswered.length ? answered().map((row) => withChanges(row, unanswered)) : answered();
  }, [fixture, local, echo, stream, reached, unanswered]);
  const rows = useRef(tabs);
  rows.current = tabs;
  const shown =
    tabs.find((tab) => tab.id === placeParam && placePath(tab.route) === location.pathname) ?? null;
  const lastShown = useRef<Place | null>(null);
  /** The Places as they stood when `lastShown` was last on screen: where it sat among them. */
  const shownAmong = useRef<readonly Place[]>([]);
  if (shown) [lastShown.current, shownAmong.current] = [shown, tabs];

  const seenSaveAs = useRef(0);
  const inventory = cut?.Inventory.outcome;
  // A failed Inventory reading forgets no Save As it saw (else an old rename would read as a move).
  if (inventory?.kind === "success")
    seenSaveAs.current =
      saveAsJournal.safeParse(inventory.value).data?.saveAs.length ?? seenSaveAs.current;

  const acts = useMemo(() => {
    const zero = { incarnation: 0, epoch: 0, rev: 0 };
    return placeActs({
      rows: () => rows.current,
      seenSaveAs: () => seenSaveAs.current,
      ticket: async () => {
        if (fixture !== null) return { hostStart: crypto.randomUUID(), ticket: 1 };
        const { hostStart, ticket } = await peClient.call("places.get", {});
        return { hostStart, ticket };
      },
      send: async (act) => {
        if (fixture === null) return peClient.call("places.put", { body: act });
        // A fixture window admits whichever document its link names.
        const named =
          act.kind === "retarget-place"
            ? act.document
            : act.kind === "open-place" && "document" in act.destination
              ? act.destination.document
              : null;
        const applied = applyPlaceIntent(rows.current, act, [], named ? [named] : []);
        if (applied.kind === "refused") return applied;
        rows.current = applied.places;
        setLocal(applied.places);
        return applied.kind === "place-saved"
          ? { kind: "place-saved", place: applied.place, bases: zero }
          : { kind: "place-closed", bases: zero };
      },
    });
  }, [fixture]);

  /** Settle one act: its refusal is the frame's failure, its saved row shows before the stream. */
  const settled = useCallback(async (acting: Promise<Acted>): Promise<Acted> => {
    const acted = await acting.catch(
      (error: unknown): Acted => ({
        kind: "refused",
        reason: "failed",
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    setFailure(acted.kind === "refused" ? acted.message : null);
    if (acted.kind === "saved")
      setEcho((all) => ({ ...all, [acted.place.id]: { place: acted.place, basis: acted.basis } }));
    return acted;
  }, []);
  /** Settle an act and show the Place it saved: the address names it, with the window keys. */
  const land = useCallback(
    async (
      visit: Visit,
      acting: Promise<Acted>,
      /** `point`: the address is this Place's own opener, so its recorded point stays. */
      options: { replace?: boolean; thread?: string; point?: boolean } = {},
    ): Promise<Landing> => {
      const acted = await settled(acting);
      if (acted.kind === "refused")
        return { kind: "stayed", reason: "refused", message: acted.message };
      const path = acted.kind === "saved" ? placePath(acted.place.route) : null;
      if (acted.kind !== "saved" || !path) return { kind: "stayed", reason: "closed" };
      if (!visit.current()) return { kind: "stayed", reason: "superseded" };
      const query = placeQuery(rawQuery(router), acted.place.id, options.point);
      if (options.thread) query.set("thread", options.thread);
      await commitAddress(visit, router, path, query, { replace: options.replace });
      return { kind: "landed", href: addressHref(path, query) };
    },
    [router, settled],
  );

  /** Move the address off gone Place `id` onto its live neighbour, else to the bare route. */
  const leave = useCallback(
    async (id: string, order: readonly Place[]): Promise<Landing> => {
      const history = historyOf(router);
      const beside = besideOf(id, order, rows.current);
      const path = (beside && placePath(beside.route)) ?? history.location.pathname;
      const next = placeQuery(rawQuery(router), beside?.id ?? "");
      if (!beside) next.delete("place");
      await commitAddress(captureVisit(history), router, path, next, { replace: true });
      return { kind: "landed", href: addressHref(path, next) };
    },
    [router],
  );

  // An address that names no Place of this route is an opener: followed once, then replaced. Once
  // is per history entry, never per address: the same link followed again is a new entry. An
  // address still naming the Place this entry showed is no opener: another window closed it, so
  // the address moves to its neighbour as a close here would, instead of seeding a new Place.
  const followed = useRef<string | undefined>(undefined);
  const reading = fixture === null && stream === null;
  useEffect(() => {
    if (
      !route ||
      !hasPlace(route) ||
      shown ||
      reading ||
      historyPoint !== null ||
      followed.current === location.entry
    )
      return;
    followed.current = location.entry;
    if (placeParam !== null && lastShown.current?.id === placeParam) {
      void leave(placeParam, shownAmong.current);
      return;
    }
    const from = manifestEntry?.needs === "project" ? lastShown.current?.document : null;
    void land(captureVisit(historyOf(router)), acts.follow(route, search, from ?? null), {
      replace: true,
      point: true,
    });
  }, [
    route,
    shown,
    reading,
    historyPoint,
    location,
    manifestEntry,
    search,
    placeParam,
    acts,
    land,
    leave,
    router,
  ]);

  const open = useCallback<ShellNavigationValue["open"]>(
    (visit, nextRoute, opener, source) => {
      if (!placePath(nextRoute))
        return Promise.resolve({
          kind: "stayed",
          reason: "refused",
          message: `Unknown route: ${nextRoute}`,
        });
      setClosedWork(null);
      if (source === "pea") setPeaOpens((n) => n + 1);
      return land(visit, acts.open(nextRoute, opener), { thread: opener?.thread });
    },
    [acts, land],
  );

  const select = useCallback<ShellNavigationValue["select"]>(
    async (visit, tab) => {
      const path = placePath(tab.route);
      if (!path) return { kind: "stayed", reason: "refused" };
      if (!visit.current()) return { kind: "stayed", reason: "superseded" };
      const query = placeQuery(rawQuery(router), tab.id);
      setFailure(null);
      await commitAddress(visit, router, path, query);
      return { kind: "landed", href: addressHref(path, query) };
    },
    [router],
  );

  const close = useCallback<ShellNavigationValue["close"]>(
    async (tab) => {
      // Where the tab sat, as the close began; its neighbour is chosen among the rows after it.
      const order = rows.current;
      const history = historyOf(router);
      // The stream may drop the row before the host answers the close: until the address moves,
      // the entry that names the closing Place is no opener.
      const opener = followed.current;
      if (rawQuery(router).get("place") === tab.id)
        followed.current = history.location.state.__TSR_key;
      const acted = await settled(acts.close(tab.id));
      if (acted.kind === "refused") {
        followed.current = opener;
        return { kind: "stayed", reason: "refused", message: acted.message };
      }
      setEcho(({ [tab.id]: _closed, ...rest }) => rest);
      const query = rawQuery(router);
      if (query.get("place") !== tab.id) return { kind: "landed", href: history.location.href };
      // The address named the closed Place: it moves to the tab beside it, else to the bare route.
      // Left as it was, it would read as an opener and seed a new Place once the row is gone.
      return leave(tab.id, order);
    },
    [acts, settled, leave, router],
  );

  const retarget = useCallback<ShellNavigationValue["retarget"]>(
    (visit, key) => {
      const place = rows.current.find((tab) => tab.id === placeParam);
      if (place) return land(visit, acts.retarget(place.id, key), { replace: true });
      return route
        ? open(visit, route, { document: key })
        : Promise.resolve({ kind: "stayed", reason: "unchanged" });
    },
    [acts, land, open, placeParam, route],
  );

  const patch = useCallback<ShellNavigationValue["patch"]>(
    async (fields) => {
      const place = rows.current.find((tab) => tab.id === placeParam);
      if (!place) return { kind: "stayed", reason: "unchanged" };
      // The field shows as the person set it while the host saves it; a refusal draws it back.
      // Each change is held on its own, so one settling never takes another's with it.
      const seq = ++patches.current;
      setUnanswered((all) => [...all, { seq, id: place.id, fields }]);
      const acted = await settled(acts.patch(place.id, fields));
      setUnanswered((all) => all.filter((change) => change.seq !== seq));
      if (acted.kind === "saved") return { kind: "landed", href: historyOf(router).location.href };
      return {
        kind: "stayed",
        reason: "refused",
        ...(acted.kind === "refused" ? { message: acted.message } : {}),
      };
    },
    [acts, settled, placeParam, router],
  );

  const write = useCallback<ShellNavigationValue["write"]>(
    (visit, query) => {
      void commitAddress(visit, router, historyOf(router).location.pathname, query, {
        replace: true,
      });
    },
    [router],
  );

  const duplicate = useCallback<ShellNavigationValue["duplicate"]>(
    (visit) =>
      placeParam
        ? land(visit, acts.duplicate(placeParam))
        : Promise.resolve({ kind: "stayed", reason: "unchanged" }),
    [acts, land, placeParam],
  );

  // A Place Pea opened may reach this window before its row does: show it when the row arrives.
  const wanted = useRef<{ id: string; visit: Visit } | null>(null);
  const showPlace = useCallback<ShellNavigationValue["showPlace"]>(
    async (visit, id, source) => {
      if (source === "pea") setPeaOpens((n) => n + 1);
      const match = rows.current.find((tab) => tab.id === id);
      wanted.current = match ? null : { id, visit };
      if (match) await select(visit, match);
    },
    [select],
  );
  useEffect(() => {
    const want = wanted.current;
    const match = want && tabs.find((tab) => tab.id === want.id);
    if (!want || !match) return;
    wanted.current = null;
    void select(want.visit, match);
  }, [tabs, select]);

  const work = useCallback<ShellNavigationValue["work"]>(
    async (visit, thread, nextRoute, resumed, closed) => {
      if (!visit.current()) return;
      setClosedWork(closed ? { ...closed, reason: resumed?.reason ?? null } : null);
      const url = resumed?.url ? new URL(resumed.url, "http://app.invalid") : null;
      const resumedRoute = url && manifestByPath.get(url.pathname)?.key;
      // A resumed link is an opener like any other; the Work's own document wins over the link's.
      const query = new URLSearchParams(url?.search);
      if (resumed?.document) query.set("target", resumed.document);
      await land(visit, acts.follow(resumedRoute ?? nextRoute, query), { thread });
    },
    [acts, land],
  );

  const workLink = useCallback(() => {
    if (!shown) return undefined;
    const fields = Object.fromEntries(placeSearch(shown));
    return subjectState(shown.route, fields).link ?? linkOf(shown) ?? undefined;
  }, [shown]);

  const opening = documents.opening(shown?.document ?? null);
  const value = useMemo<ShellNavigationValue>(
    () => ({
      route,
      tabs,
      active: shown,
      canDuplicate: !!shown && placePolicy(shown.route) !== "singleton",
      failure,
      peaOpens,
      closedWork,
      document: {
        key: shown?.document ?? null,
        title: documents.titleOf(shown?.document ?? null),
        bound: opening.kind === "bound",
        closed: opening.kind === "closed",
        busy: opening.kind === "checking",
        act: opening.kind === "bound" ? opening.act : null,
      },
      open,
      select,
      close,
      retarget,
      patch,
      write,
      duplicate,
      showPlace,
      work,
      workLink,
    }),
    [
      route,
      tabs,
      shown,
      failure,
      peaOpens,
      closedWork,
      documents,
      opening,
      open,
      select,
      close,
      retarget,
      patch,
      write,
      duplicate,
      showPlace,
      work,
      workLink,
    ],
  );

  return (
    <ShellNavigationContext.Provider value={value}>{children}</ShellNavigationContext.Provider>
  );
}

/* ── A route's Place ─────────────────────────────────────────────────────────── */

/** A page value as callers may hold it: read-only all the way down. `patch` parses it anyway. */
type Held<T> = T extends object ? { readonly [K in keyof T]: Held<T[K]> } : T;

/**
 * The Place a route shows, as its declared page: every field its stored value or its default. The
 * route reads its fields here and changes them through `patch`; nothing else holds them. The
 * recorded point (`at`, `compare`) and the fixture are the window's, read from the address.
 */
export function usePlace<R extends RouteKey>(route: R) {
  const nav = useShellNavigation();
  const router = useRouter();
  const { fixture, compare, at, queryTarget } = useRouterState({
    select: ({ location: { search } }) => ({
      fixture: fixtureName(search),
      compare: search.compare === "now",
      at: typeof search.at === "string" ? search.at : null,
      queryTarget: typeof search.target === "string" ? search.target : null,
    }),
  });
  // A retained route keeps the Place it last showed while another route is on top.
  // When viewing a recorded checkpoint (?at=), never let a retained Place supply another document
  // or file-scoped Work.
  const held = useRef<Place | null>(null);
  if (nav?.active?.route === route) held.current = nav.active;
  const row = at ? null : held.current;
  const address = routeAddress(route);
  const path = address.path;
  const fields = row?.fields;
  const page = useMemo(() => address.pageOf(fields ?? {}), [address, fields]);
  const historicalDocument = at ? (documentKeySchema.safeParse(queryTarget).data ?? null) : null;
  const document = row?.document ?? historicalDocument;
  const work = row?.work ?? null;
  const target = useMemo<ExecutionTarget | null>(
    () => (document ? { kind: "document", key: document } : null),
    [document],
  );
  /** `work` names a file's Work by its key, on its own route; any other Work is the document's. */
  const workBinding = useMemo<WorkBinding>(() => {
    const named = work ? parseWorkKey(work) : null;
    if (named?.binding === "file") return named.route === route ? { file: named.file } : null;
    return document ? { target: document } : null;
  }, [document, work, route]);
  const search = useMemo(() => (row ? Object.fromEntries(placeSearch(row)) : {}), [row]);
  const historyAddress = useMemo<HistoryAddressPort>(
    () => ({
      read: () => rawQuery(router),
      view: (query, visit) => void commitAddress(visit, router, path, query, { replace: true }),
      subscribe: (listener) => historyOf(router).subscribe(listener),
    }),
    [router, path],
  );
  const send = nav?.patch;
  // A patch moves only the keys it names, each checked by its own field schema. Parsing the
  // change through the whole page schema (`.partial()`) fills every omitted defaulted key
  // (`system: []`) and clears it: a radius-only change emptied the open systems (mk-w0-1).
  const fieldSchemas: Readonly<Record<string, z.ZodType>> = address.schema.shape;
  const patch = useCallback(
    (change: Held<Partial<RoutePage<R>>>) =>
      send?.(
        Object.fromEntries(
          Object.entries(change).map(([name, value]) => {
            const field = fieldSchemas[name];
            if (!field) throw Error(`${route} has no field ${name}`);
            return [name, value === undefined ? null : jsonValue.parse(field.parse(value))];
          }),
        ),
      ),
    [send, fieldSchemas, route],
  );
  const picked = fields?.selected;
  const selected = useMemo(
    () => (focusSelectionSchema.safeParse(picked).data ?? []).map(({ id }) => id),
    [picked],
  );
  const select = useCallback(
    (ids: readonly string[]) =>
      send?.({ selected: ids.length ? ids.map((id) => ({ kind: "focus", id })) : null }),
    [send],
  );
  return {
    fixture,
    compare,
    page,
    patch,
    selected,
    select,
    document,
    target,
    workBinding,
    search,
    historyAddress,
  };
}
