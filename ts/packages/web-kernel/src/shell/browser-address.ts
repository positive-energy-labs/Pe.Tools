import {
  createBrowserHistory,
  createHistory,
  createMemoryHistory,
  type HistoryLocation,
  type RouterHistory,
} from "@tanstack/react-router";

import {
  addressQueue,
  captureVisit,
  currentVisit,
  generation,
  claim,
  mint,
  publish,
  routerEntryToken,
  type EntryState,
  type EntryEvent,
  type AddressHistory,
  type AddressJob,
  type Visit,
} from "./address-intent";
export {
  captureVisit,
  currentVisit,
  requestAddress,
  reachedRouterEntry,
  routerEntryToken,
  VisitEnded,
  type AddressHistory,
  type Visit,
} from "./address-intent";

type Blocker = Parameters<RouterHistory["block"]>[0];
type Repair = {
  href: string;
  state: object;
  ignoreBlocker?: boolean;
  current?: () => boolean;
  applied?: () => void;
};
type RepairDirection = "back" | "recover" | "replace";
const addressQueues = new WeakMap<
  AddressHistory,
  {
    enqueue: ReturnType<typeof addressQueue>["enqueue"];
    replace(repair: Repair, current: () => boolean): void | Promise<void>;
    stillDrawn(): boolean;
  }
>();
const browserOwners = new WeakMap<Window, AddressHistory>();

function guardWrites(
  history: RouterHistory,
  blockers: () => Blocker[],
  locationAt: (href: string, state: HistoryLocation["state"]) => HistoryLocation,
  rejected?: () => void,
  stillDrawn = () => true,
) {
  const owner = generation(history);
  owner.managed = true;
  const { enqueue, cancel } = addressQueue();
  // Observe landings before router subscribers can enqueue writes based on the new address.
  let reached = history.location;
  const unsubscribe = history.subscribe(({ location }) => {
    if (location === reached) return;
    reached = location;
    owner.landed++;
  });
  const destroy = history.destroy;
  history.destroy = () => {
    owner.destroyed = true;
    cancel();
    unsubscribe();
    addressQueues.delete(history);
    destroy();
  };
  const rawReplace = history.replace;
  function apply(
    action: "PUSH" | "REPLACE",
    href: string,
    state: object,
    ignoreBlocker: boolean | undefined,
    current: () => boolean,
    write: () => void,
  ) {
    if (!current()) return;
    const pending = ignoreBlocker || typeof document === "undefined" ? [] : blockers();
    if (!pending.length) return write();
    return (async () => {
      for (const { blockerFn } of pending) {
        if (!current()) return;
        const blocked = await blockerFn({
          currentLocation: history.location,
          nextLocation: locationAt(href, {
            ...state,
            __TSR_index: history.location.state.__TSR_index + Number(action === "PUSH"),
          }),
          action,
        });
        if (!current()) return;
        if (blocked) return rejected?.();
      }
      if (current()) write();
    })();
  }
  addressQueues.set(history, {
    enqueue,
    stillDrawn,
    replace: (repair, current) =>
      apply("REPLACE", repair.href, repair.state, repair.ignoreBlocker, current, () => {
        rawReplace(repair.href, repair.state, { ignoreBlocker: true });
        repair.applied?.();
      }),
  });
  for (const [method, action] of [
    ["push", "PUSH"],
    ["replace", "REPLACE"],
  ] as const) {
    const write = history[method];
    history[method] = (href, state, options) => {
      const expected = owner.requested ?? owner.value;
      const landed = owner.landed;
      owner.requested = undefined;
      enqueue(() =>
        apply(
          action,
          href,
          state,
          options?.ignoreBlocker,
          () => !owner.destroyed && owner.value === expected && owner.landed === landed,
          () => write(href, state, { ...options, ignoreBlocker: true }),
        ),
      );
    };
  }
  return enqueue;
}

type PlaceHistory = {
  available(id: string): boolean | undefined;
  skipped(href: string, action: "back" | "forward"): void;
  exhausted(id: string): void;
};

const placeHistories = new WeakMap<
  AddressHistory,
  {
    places?: PlaceHistory;
    traverseRepair(direction: RepairDirection, started?: () => void): Promise<void> | undefined;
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

export function repairAddress(
  history: AddressHistory,
  draft: (at: HistoryLocation) => Repair | undefined,
) {
  enqueueRepair(history, draft);
}

function enqueueRepair(
  history: AddressHistory,
  draft: (at: HistoryLocation) => Repair | undefined,
  traverse?: () => Promise<void> | undefined,
) {
  const queue = addressQueues.get(history);
  if (!queue) return;
  const subject = history.location;
  const owner = generation(history);
  const landed = owner.landed;
  const stillHere = () =>
    !owner.destroyed &&
    owner.landed === landed &&
    history.location === subject &&
    queue.stillDrawn();
  queue.enqueue(() => {
    if (!stillHere()) return;
    const replacement = draft(history.location);
    if (!replacement) return;
    const traversal = traverse?.();
    if (traversal) return traversal;
    const visit = currentVisit(history);
    return queue.replace(
      replacement,
      () => stillHere() && visit.current() && (replacement.current?.() ?? true),
    );
  });
}

export function repairClosedPlace(
  history: AddressHistory,
  id: string,
  direction: RepairDirection,
  draft: (at: HistoryLocation) => Repair | undefined,
  started?: () => void,
) {
  enqueueRepair(
    history,
    (at) => (new URLSearchParams(at.search).get("place") === id ? draft(at) : undefined),
    () => placeHistories.get(history)?.traverseRepair(direction, started),
  );
}
export const canGoForward = (history: AddressHistory) =>
  placeHistories.get(history)?.canGoForward() ?? false;

const placeIn = (url: URL) => url.searchParams.get("place");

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
  type Move = {
    skip?: boolean;
    go?: boolean;
    thread?: string | null;
    rejected?: NonNullable<EntryEvent["rejectedTraversal"]>;
  };
  type Flight = Move & { finish: () => void };
  let inFlight: Flight | undefined;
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
  const dispatch = (delta: number, flight: Flight) => {
    inFlight = flight;
    native.go(delta);
  };
  const move = (delta: number, options: Move) => {
    if (!delta) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    dispatch(delta, { ...options, finish: resolve });
    return promise;
  };
  const write = (href: string, state: EntryState, push: boolean) => {
    const next = locationAt(href, { ...state, __TSR_index: index() + Number(push) });
    const token = publish(next, push ? mint() : routerEntryToken(current.state));
    if (push) native.pushState(nativeState(next, token), "", href);
    else native.replaceState(nativeState(next, token), "", href);
    current = next;
    remember(push);
    emit(push ? "PUSH" : "REPLACE");
  };
  const atNativeAddress = () =>
    current.href === locationAt(win.location.href, current.state).href &&
    readNativeState()?.peRouterEntry?.id === routerEntryToken(current.state).id;
  const scheduleMove = (plan: AddressJob) => {
    const visit = captureVisit(history);
    enqueue(() => {
      if (visit.current()) return plan();
    });
  };
  const browserIndex = () => readNativeState()?.__TSR_index ?? nativeIndex() ?? index();
  const step = (direction: number, skip: boolean) => {
    const here = browserIndex();
    const known = entries(here);
    const destination = nextLive(here + direction, direction, known);
    if (destination !== undefined) return move(destination - here, { skip });
    // Unobserved entries can exist beyond this document. Avoid requests at known boundaries.
    const canStep =
      direction < 0 ? (win.navigation?.canGoBack ?? here > 0) : win.navigation?.canGoForward;
    if (!known.has(here + direction) && canStep) return move(direction, { skip });
  };
  const history = createHistory({
    getLocation: () => current,
    getLength: () => native.length,
    pushState: (href, state) => write(href, state, true),
    replaceState: (href, state) => write(href, state, false),
    go: (delta) =>
      scheduleMove(() => {
        const here = browserIndex();
        if (entries(here).has(here + delta)) return move(delta, { go: true });
      }),
    back: (skip) => scheduleMove(() => step(-1, skip)),
    forward: (skip) => scheduleMove(() => step(1, skip)),
    createHref: (href) => href,
    notifyOnIndexChange: false,
    getBlockers: () => blockers,
    setBlockers: (next) => {
      blockers = next;
    },
    onBlocked: () => emit("reject"),
    destroy() {
      if (browserOwners.get(win) === history) browserOwners.delete(win);
      win.removeEventListener("popstate", beginPop);
      win.removeEventListener("beforeunload", beforeUnload);
    },
  });
  const enqueue = guardWrites(
    history,
    () => blockers,
    locationAt,
    () => emit("reject"),
    atNativeAddress,
  );
  browserOwners.set(win, history);
  const previousInThread = () => {
    const thread = threadIn(current.href);
    const target = nextLive(index() - 1, -1, entries(index()), thread);
    return target === undefined ? undefined : { target, thread };
  };
  const recoverTarget = () => {
    const navigation = win.navigation;
    if (!navigation && reachedFrom !== undefined && reachedFrom !== index()) {
      const origin = reachedFrom;
      reachedFrom = undefined;
      const direction = Math.sign(index() - origin);
      const known = entries(index());
      const previous = known.get(origin);
      const target =
        nextLive(index() + direction, direction, known) ??
        (previous && available(previous) ? origin : undefined);
      return target === undefined ? undefined : { target, thread: undefined };
    }
    const activation = navigation?.activation;
    const from = navigation?.entries().find(({ key }) => key === activation?.from?.key);
    const here = nativeIndex();
    if (activation?.navigationType !== "traverse" || !from || here === undefined)
      return previousInThread();
    const direction = Math.sign(here - from.index);
    if (!direction) return;
    const known = entries(index());
    const origin = index() + from.index - here;
    const target =
      nextLive(index() + direction, direction, known) ??
      (from.url && available(from.url) ? origin : undefined);
    return target === undefined ? undefined : { target, thread: undefined };
  };
  const owner = {
    places: undefined as PlaceHistory | undefined,
    canGoForward: () => win.navigation?.canGoForward ?? observed.has(index() + 1),
    traverseRepair(direction: RepairDirection, started?: () => void) {
      const plan =
        direction === "recover"
          ? recoverTarget()
          : direction === "back"
            ? previousInThread()
            : undefined;
      if (!plan || plan.target === index()) return;
      started?.();
      return move(plan.target - index(), { skip: true, thread: plan.thread });
    },
  };
  placeHistories.set(history, owner);
  function beginPop() {
    const pending = inFlight;
    inFlight = undefined;
    const nativeEntry = readNativeState();
    const nextIndex = nativeEntry?.__TSR_index ?? nativeIndex() ?? index() - 1;
    if (pending?.rejected) {
      emit("reject", pending.rejected);
      pending.finish();
      return;
    }
    // The queue marks a traversal only when it sends it. A queued repair owns no popstate.
    const visit = pending ? currentVisit(history) : captureVisit(history);
    void pop(visit, nativeEntry, nextIndex, pending).finally(() => {
      if (pending && inFlight?.finish !== pending.finish) pending.finish();
    });
  }
  async function pop(
    visit: Visit,
    nativeEntry: EntryState | null,
    nextIndex: number,
    pending?: Flight,
  ) {
    const next = locationAt(win.location.href, { ...nativeEntry, __TSR_index: nextIndex });
    const continueTraversal = (delta: number, options: Move) => {
      if (pending) dispatch(delta, { ...options, finish: pending.finish });
      else
        enqueue(() => {
          if (visit.current() && locationAt(win.location.href, next.state).href === next.href)
            return move(delta, options);
        });
    };
    const delta = nextIndex - index();
    if (!delta && next.href === current.href) {
      const id = placeIn(new URL(current.href, win.location.href));
      if (id && !available(current.href)) owner.places?.exhausted(id);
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
      continueTraversal(destination - nextIndex, {
        skip: pending?.skip ?? false,
        go: pending?.go ?? false,
        thread: pending?.thread,
      });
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
          continueTraversal(-delta, { rejected: type });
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

/** Snapshot the address without exposing the browser's writable Location object. */
export const browserAddress = () => new URL(window.location.href);
export const browserHasDocument = () => typeof document !== "undefined";
export const browserHasWindow = () => typeof window !== "undefined";

function leaveDocument(write: () => void, visit?: Visit) {
  const history = browserOwners.get(window);
  const queue = history && addressQueues.get(history);
  if (!queue || !history) {
    if (!visit || visit.current()) write();
    return;
  }
  const owner = generation(history);
  const landed = owner.landed;
  queue.enqueue(() => {
    if (owner.landed === landed && queue.stillDrawn() && (!visit || visit.current())) write();
  });
}

/** Host recovery and other system reloads preserve the current URL. */
export const reloadSystemAddress = (visit?: Visit) =>
  leaveDocument(() => window.location.reload(), visit);

/** Startup cleanup is synchronous until a mounted adapter owns the address. */
export function replaceBrowserStartupAddress(href: string | URL) {
  const history = browserOwners.get(window);
  if (history) {
    repairAddress(history, (at) => ({ href: String(href), state: at.state, ignoreBlocker: true }));
  } else {
    window.history.replaceState(window.history.state, "", href);
  }
}

export const followExternalAddress = (visit: Visit, href: string) =>
  leaveDocument(() => window.location.assign(href), visit);

export function openSeparateWindow(href: string, ...features: [features?: string]) {
  const popup = window.open(href, "_blank", ...features);
  if (!popup) return false;
  popup.opener = null;
  return true;
}
