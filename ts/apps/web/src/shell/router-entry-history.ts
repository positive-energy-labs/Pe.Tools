import {
  createBrowserHistory,
  createHistory,
  createMemoryHistory,
  type HistoryLocation,
  type RouterHistory,
} from "@tanstack/react-router";

export type AddressHistory = Pick<RouterHistory, "location" | "subscribe" | "block">;
type VisitSource = { readonly location: unknown };
type Generation = { value: number; managed: boolean; requested?: number };
const generations = new WeakMap<VisitSource, Generation>();
const generation = (source: VisitSource) => {
  let state = generations.get(source);
  if (!state) generations.set(source, (state = { value: 0, managed: false }));
  return state;
};
const visitNumber = Symbol("visit generation");
export type Visit = (<T>(action: () => T) => T) & {
  current(): boolean;
  readonly [visitNumber]: { state: Generation; value: number };
};

export class VisitEnded extends Error {}

export function currentVisit(source: VisitSource): Visit {
  const state = generation(source);
  const value = state.value;
  const location = source.location;
  const current = () => state.value === value && (state.managed || location === source.location);
  return Object.assign(
    <T>(action: () => T) => {
      if (!current()) throw new VisitEnded();
      return action();
    },
    { current, [visitNumber]: { state, value } },
  );
}

export function captureVisit(source: VisitSource): Visit {
  generation(source).value++;
  return currentVisit(source);
}

/** Hand the router's synchronous history request its generation without storing it in the entry. */
export function requestAddress<T>(history: AddressHistory, visit: Visit, request: () => T): T {
  const state = generation(history);
  if (visit[visitNumber].state !== state) throw new VisitEnded();
  return visit(() => {
    const previous = state.requested;
    state.requested = visit[visitNumber].value;
    try {
      return request();
    } finally {
      state.requested = previous;
    }
  });
}

type Blocker = Parameters<RouterHistory["block"]>[0];
function guardWrites(
  history: RouterHistory,
  blockers: () => Blocker[],
  locationAt: (href: string, state: HistoryLocation["state"]) => HistoryLocation,
  rejected?: () => void,
) {
  const owner = generation(history);
  owner.managed = true;
  for (const [method, action] of [
    ["push", "PUSH"],
    ["replace", "REPLACE"],
  ] as const) {
    const write = history[method];
    history[method] = (href, state, options) => {
      const expected = owner.requested ?? owner.value;
      owner.requested = undefined;
      const commit = () => {
        if (owner.value !== expected) return;
        write(href, state, { ...options, ignoreBlocker: true });
      };
      const pending = options?.ignoreBlocker || typeof document === "undefined" ? [] : blockers();
      if (!pending.length) return commit();
      void (async () => {
        for (const { blockerFn } of pending) {
          if (owner.value !== expected) return;
          const blocked = await blockerFn({
            currentLocation: history.location,
            nextLocation: locationAt(href, {
              ...state,
              __TSR_index: history.location.state.__TSR_index + Number(method === "push"),
            }),
            action,
          });
          if (owner.value !== expected) return;
          if (blocked) return rejected?.();
        }
        commit();
      })();
    };
  }
}

type EntryToken = Readonly<{
  id: string;
  claimed: true;
}>;
type EntryState = HistoryLocation["state"] & {
  peRouterEntry?: EntryToken;
  peHistoryBranch?: string;
};
type EntryEvent = Readonly<{
  kind: "reach" | "PUSH" | "REPLACE" | "BACK" | "FORWARD" | "GO" | "reject";
  href: string;
  token: EntryToken;
  rejectedTraversal?: "BACK" | "FORWARD" | "GO";
}>;
type PlaceHistory = {
  available(id: string): boolean | undefined;
  skipped(href: string, action: "back" | "forward"): void;
  exhausted(): void;
};

const placeHistories = new WeakMap<
  AddressHistory,
  {
    places?: PlaceHistory;
    backFromClosed(): boolean;
    recoverClosedEntry(): boolean;
    canGoForward(): boolean;
  }
>();

export function watchPlaceHistory(history: AddressHistory, places: PlaceHistory) {
  const owner = placeHistories.get(history);
  if (!owner) return;
  owner.places = places;
  return () => {
    delete owner.places;
  };
}

export const backFromClosedPlace = (history: AddressHistory) =>
  placeHistories.get(history)?.backFromClosed() ?? false;
export const recoverClosedEntry = (history: AddressHistory) =>
  placeHistories.get(history)?.recoverClosedEntry() ?? false;
export const canGoForward = (history: AddressHistory) =>
  placeHistories.get(history)?.canGoForward() ?? false;

const placeIn = (url: URL) => url.searchParams.get("place");

export function routerEntryToken(state: EntryState): EntryToken {
  const token = state.peRouterEntry;
  if (!token) throw Error("Router history must publish a claimed entry token");
  return token;
}

export function reachedRouterEntry(state: EntryState): EntryToken | null {
  return state.peRouterEntry ?? null;
}

const mint = (): EntryToken => ({
  id: globalThis.crypto.getRandomValues(new Uint32Array(4)).join("-"),
  claimed: true,
});

function publish(location: HistoryLocation, token: EntryToken): EntryToken {
  // Router Core compares enumerable user state to decide whether a commit is a no-op.
  Object.defineProperty(location.state, "peRouterEntry", {
    value: token,
    configurable: true,
    enumerable: false,
    writable: false,
  });
  return token;
}

function claim(location: HistoryLocation): EntryToken {
  const state: EntryState = location.state;
  return publish(location, state.peRouterEntry ?? mint());
}

export function createRouterEntryHistory(
  win: Window = window,
  trace?: (event: EntryEvent) => void,
): RouterHistory {
  const native = win.history;
  const readNativeState = (): EntryState | null => native.state;
  const previousState = readNativeState();
  // Use TanStack's bootstrap for its scroll-restoration metadata.
  const bootstrap = createBrowserHistory({ window: win });
  let current = bootstrap.location;
  bootstrap.destroy();
  Object.assign(current.state, { ...previousState, ...current.state });
  const nativeIndex = () => win.navigation?.currentEntry?.index;
  current.state.__TSR_index = previousState?.__TSR_index ?? nativeIndex() ?? 0;
  const branch = previousState?.peHistoryBranch ?? mint().id;
  const storageKey = `pe.history.${branch}`;
  const nativeState = (location: HistoryLocation, token = routerEntryToken(location.state)) => ({
    ...location.state,
    peRouterEntry: token,
    ...(win.navigation ? {} : { peHistoryBranch: branch }),
  });
  native.replaceState(nativeState(current, claim(current)), "");

  let blockers: Blocker[] = [];
  type Move = { skip: boolean; go?: boolean; system?: boolean; thread?: string | null };
  let expected: (Move & { index: number }) | undefined;
  let rollback: { index: number; type: NonNullable<EntryEvent["rejectedTraversal"]> } | undefined;
  const index = () => current.state.__TSR_index;
  // On older engines the browser cannot expose inactive URLs. Keep this app branch's observed
  // entries in the tab's session storage so reloading a known entry keeps its forward visits.
  const observed = new Map<number, string>();
  let reachedFrom: number | undefined;
  if (!win.navigation) {
    try {
      const saved: { entries: [number, string][]; active: number } = JSON.parse(
        win.sessionStorage.getItem(storageKey) ?? '{"entries":[]}',
      );
      for (const [index, href] of saved.entries) {
        if (Number.isSafeInteger(index) && typeof href === "string") observed.set(index, href);
      }
      const load = win.performance?.getEntriesByType("navigation")[0] as
        | PerformanceNavigationTiming
        | undefined;
      if (load?.type === "back_forward" && Number.isSafeInteger(saved.active))
        reachedFrom = saved.active;
    } catch {
      observed.clear();
    }
  }
  const remember = (push = false) => {
    if (win.navigation) return;
    if (push) for (const at of observed.keys()) if (at >= index()) observed.delete(at);
    observed.set(index(), current.href);
    try {
      win.sessionStorage.setItem(
        storageKey,
        JSON.stringify({ entries: [...observed], active: index() }),
      );
    } catch {
      // Storage can be disabled. This document still knows its own visits.
    }
  };
  remember();
  const entries = (here: number) => {
    const navigation = win.navigation;
    const browserIndex = navigation?.currentEntry?.index;
    if (!navigation || browserIndex === undefined || browserIndex < 0) return observed;
    return new Map(
      navigation
        .entries()
        .flatMap((entry) => (entry.url ? [[here + entry.index - browserIndex, entry.url]] : [])),
    );
  };
  const available = (href: string) => {
    const id = placeIn(new URL(href, win.location.href));
    return !id || owner.places?.available(id) !== false;
  };
  const threadIn = (href: string) => new URL(href, win.location.href).searchParams.get("thread");
  const samePlace = (href: string) => {
    const from = new URL(current.href, win.location.href);
    const to = new URL(href, from);
    const id = placeIn(from);
    return id !== null && id === placeIn(to) && threadIn(from.href) === threadIn(to.href);
  };
  const nextLive = (
    at: number,
    direction: number,
    known: ReadonlyMap<number, string>,
    thread?: string | null,
  ) => {
    for (let cursor = at; ; cursor += direction) {
      const href = known.get(cursor);
      if (!href) return undefined;
      if (
        available(href) &&
        !samePlace(href) &&
        (thread === undefined || threadIn(href) === thread)
      )
        return cursor;
    }
  };
  const emit = (kind: EntryEvent["kind"], rejectedTraversal?: EntryEvent["rejectedTraversal"]) =>
    trace?.({
      kind,
      href: current.href,
      token: routerEntryToken(current.state),
      rejectedTraversal,
    });
  const locationAt = (href: string, state: EntryState): HistoryLocation => {
    const { pathname, search, hash } = new URL(href, win.location.href);
    return { href: pathname + search + hash, pathname, search, hash, state };
  };
  const move = (delta: number, options: Move) => {
    if (!delta) return;
    expected = { index: index() + delta, ...options };
    native.go(delta);
  };
  const repairTraversal = (delta: number, thread?: string | null) =>
    move(delta, { skip: true, system: true, thread });
  const write = (href: string, state: EntryState, push: boolean) => {
    const next = locationAt(href, { ...state, __TSR_index: index() + Number(push) });
    const token = publish(next, push ? mint() : routerEntryToken(current.state));
    if (push) native.pushState(nativeState(next, token), "", href);
    else native.replaceState(nativeState(next, token), "", href);
    current = next;
    remember(push);
    emit(push ? "PUSH" : "REPLACE");
  };
  const step = (direction: number, skip: boolean) => {
    const known = entries(index());
    const destination = nextLive(index() + direction, direction, known);
    if (destination !== undefined) move(destination - index(), { skip });
    // Navigation API entries stop at the origin boundary. The browser can still leave it.
    else if (!known.has(index() + direction)) move(direction, { skip });
  };
  const history = createHistory({
    getLocation: () => current,
    getLength: () => native.length,
    pushState: (href, state) => write(href, state, true),
    replaceState: (href, state) => write(href, state, false),
    go: (delta) => move(delta, { skip: false, go: true }),
    back: (skip) => step(-1, skip),
    forward: (skip) => step(1, skip),
    createHref: (href) => href,
    notifyOnIndexChange: false,
    getBlockers: () => blockers,
    setBlockers: (next) => {
      blockers = next;
    },
    onBlocked: () => emit("reject"),
    destroy() {
      win.removeEventListener("popstate", beginPop);
      win.removeEventListener("beforeunload", beforeUnload);
    },
  });
  guardWrites(
    history,
    () => blockers,
    locationAt,
    () => emit("reject"),
  );
  const owner = {
    places: undefined as PlaceHistory | undefined,
    canGoForward: () => win.navigation?.canGoForward ?? observed.has(index() + 1),
    backFromClosed() {
      // Closing a tool keeps the current conversation just as selecting a tool does.
      const thread = threadIn(current.href);
      const previous = nextLive(index() - 1, -1, entries(index()), thread);
      if (previous === undefined) return false;
      repairTraversal(previous - index(), thread);
      return true;
    },
    recoverClosedEntry(): boolean {
      const navigation = win.navigation;
      if (!navigation && reachedFrom !== undefined && reachedFrom !== index()) {
        const origin = reachedFrom;
        reachedFrom = undefined;
        const direction = Math.sign(index() - origin);
        const known = entries(index());
        const target =
          nextLive(index() + direction, direction, known) ??
          (known.has(origin) && available(known.get(origin)!) ? origin : undefined);
        if (target === undefined) return false;
        repairTraversal(target - index());
        return true;
      }
      const activation = navigation?.activation;
      const from = navigation?.entries().find(({ key }) => key === activation?.from?.key);
      const here = nativeIndex();
      if (activation?.navigationType !== "traverse" || !from || here === undefined)
        return owner.backFromClosed();
      const direction = Math.sign(here - from.index);
      if (!direction) return false;
      const known = entries(index());
      const origin = index() + from.index - here;
      const target =
        nextLive(index() + direction, direction, known) ??
        (from.url && available(from.url) ? origin : undefined);
      if (target === undefined) return false;
      repairTraversal(target - index());
      return true;
    },
  };
  placeHistories.set(history, owner);
  function beginPop() {
    const nativeEntry = readNativeState();
    const nextIndex = nativeEntry?.__TSR_index ?? nativeIndex() ?? expected?.index ?? index() - 1;
    const pending = expected?.index === nextIndex ? expected : undefined;
    expected = undefined;
    if (rollback && rollback.index === nextIndex) {
      const { type } = rollback;
      rollback = undefined;
      emit("reject", type);
      return;
    }
    rollback = undefined;
    // Repairs and the continuation of a skip belong to the traversal already in flight.
    const visit = pending?.system ? currentVisit(history) : captureVisit(history);
    void pop(visit, nativeEntry, nextIndex, pending);
  }
  async function pop(
    visit: Visit,
    nativeEntry: EntryState | null,
    nextIndex: number,
    pending?: Move,
  ) {
    const next = locationAt(win.location.href, { ...nativeEntry, __TSR_index: nextIndex });
    const delta = nextIndex - index();
    if (!delta && next.href === current.href) {
      if (!available(current.href)) owner.places?.exhausted();
      return;
    }
    const type = pending?.go || Math.abs(delta) !== 1 ? "GO" : delta < 0 ? "BACK" : "FORWARD";
    if (delta && (!available(next.href) || samePlace(next.href))) {
      const direction = Math.sign(delta);
      const known = entries(nextIndex);
      const live = nextLive(nextIndex + direction, direction, known, pending?.thread);
      if (!available(next.href)) owner.places?.skipped(next.href, delta < 0 ? "back" : "forward");
      // Do not publish a skipped URL to the router. If the rest of this direction is exhausted,
      // return to the entry that is still drawn.
      const destination = live ?? index();
      expected = {
        index: destination,
        skip: pending?.skip ?? false,
        go: pending?.go ?? false,
        system: true,
        thread: pending?.thread,
      };
      native.go(destination - nextIndex);
      return;
    }
    if (!pending?.skip) {
      for (const { blockerFn } of blockers) {
        const rejected = await blockerFn({
          currentLocation: current,
          nextLocation: next,
          action: type,
        });
        if (!visit.current()) return;
        if (rejected && delta !== 0) {
          rollback = { index: index(), type };
          visit(() => native.go(-delta));
          return;
        }
      }
    }
    const nextState: EntryState = next.state;
    const unstamped = !nextState.peRouterEntry;
    const token = claim(next);
    if (unstamped) native.replaceState(nativeState(next, token), "");
    current = next;
    remember();
    emit(type);
    history.notify(type === "GO" ? { type, index: delta } : { type });
  }
  function beforeUnload(event: BeforeUnloadEvent) {
    if (
      !blockers.some(({ enableBeforeUnload = true }) =>
        typeof enableBeforeUnload === "function" ? enableBeforeUnload() : enableBeforeUnload,
      )
    )
      return;
    event.preventDefault();
    event.returnValue = "";
  }
  win.addEventListener("popstate", beginPop);
  win.addEventListener("beforeunload", beforeUnload);
  emit("reach");
  return history;
}

export function createMemoryEntryHistory(
  options?: Parameters<typeof createMemoryHistory>[0],
): RouterHistory {
  const history = createMemoryHistory(options);
  let blockers: Blocker[] = [];
  const adapter: RouterHistory = {
    ...history,
    get length() {
      return history.length;
    },
    get location() {
      claim(history.location);
      return history.location;
    },
    push(href, state, options) {
      history.push(href, { ...state, peRouterEntry: mint() }, options);
    },
    replace(href, state, options) {
      history.replace(href, { ...state, peRouterEntry: claim(history.location) }, options);
    },
    back(options) {
      captureVisit(adapter);
      history.back(options);
    },
    forward(options) {
      captureVisit(adapter);
      history.forward(options);
    },
    go(index, options) {
      captureVisit(adapter);
      history.go(index, options);
    },
    block(blocker) {
      blockers = [...blockers, blocker];
      return () => {
        blockers = blockers.filter((entry) => entry !== blocker);
      };
    },
    subscribe(listener) {
      return history.subscribe((event) => {
        claim(event.location);
        listener(event);
      });
    },
  };
  guardWrites(
    adapter,
    () => blockers,
    (href, state) => {
      const url = new URL(href, "http://history.invalid");
      return { href, pathname: url.pathname, search: url.search, hash: url.hash, state };
    },
  );
  return adapter;
}
