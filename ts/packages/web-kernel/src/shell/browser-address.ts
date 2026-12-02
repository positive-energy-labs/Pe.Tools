import {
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
  let repairing = false;
  const unsubscribe = history.subscribe(({ location }) => {
    if (location === reached) return;
    reached = location;
    if (!repairing) owner.landed++;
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
        // A repair corrects the current entry without superseding a queued person navigation.
        repairing = true;
        try {
          rawReplace(repair.href, repair.state, { ignoreBlocker: true });
        } finally {
          repairing = false;
        }
        repair.applied?.();
      }),
  });
  for (const [method, action] of [
    ["push", "PUSH"],
    ["replace", "REPLACE"],
  ] as const) {
    const write = history[method];
    history[method] = (href, state, options) => {
      const requested = owner.requested;
      const expected = requested ?? owner.value;
      const landed = owner.landed;
      const basis = history.location;
      owner.requested = undefined;
      enqueue(() =>
        apply(
          action,
          href,
          state,
          options?.ignoreBlocker,
          () =>
            !owner.destroyed &&
            owner.value === expected &&
            owner.landed === landed &&
            (requested !== undefined || history.location === basis),
          () => write(href, state, { ...options, ignoreBlocker: true }),
        ),
      );
    };
  }
}

export function repairAddress(
  history: AddressHistory,
  draft: (at: HistoryLocation) => Repair | undefined,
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
    const visit = currentVisit(history);
    return queue.replace(
      replacement,
      () => stillHere() && visit.current() && (replacement.current?.() ?? true),
    );
  });
}

export function createRouterEntryHistory(
  win: Window = window,
  trace?: (event: EntryEvent) => void,
): RouterHistory {
  const readNativeState = (): EntryState | null => win.history.state;
  const nativeIndex = () => win.navigation?.currentEntry?.index;
  const locationAt = (href: string, state: EntryState): HistoryLocation => {
    const { pathname, search, hash } = new URL(href, win.location.href);
    return { href: pathname + search + hash, pathname, search, hash, state };
  };
  const previousState = readNativeState();
  let current = locationAt(win.location.href, {
    ...previousState,
    __TSR_index: previousState?.__TSR_index ?? nativeIndex() ?? 0,
  });
  const nativeState = (location: HistoryLocation, token = routerEntryToken(location.state)) => ({
    ...location.state,
    peRouterEntry: token,
  });
  function stampEntry(location: HistoryLocation) {
    const token = claim(location);
    // TanStack uses this key for scroll restoration, including entries it did not create.
    location.state.__TSR_key ??= location.state.key ?? token.id;
    location.state.key ??= location.state.__TSR_key;
    win.history.replaceState(nativeState(location, token), "");
  }
  stampEntry(current);

  let blockers: Blocker[] = [];
  const index = () => current.state.__TSR_index;
  const emit = (kind: EntryEvent["kind"]) =>
    trace?.({ kind, href: current.href, token: routerEntryToken(current.state) });
  const write = (href: string, state: EntryState, push: boolean) => {
    const next = locationAt(href, { ...state, __TSR_index: index() + Number(push) });
    const token = publish(next, push ? mint() : routerEntryToken(current.state));
    if (push) win.history.pushState(nativeState(next, token), "", href);
    else win.history.replaceState(nativeState(next, token), "", href);
    current = next;
    emit(push ? "PUSH" : "REPLACE");
  };
  const atNativeAddress = () =>
    current.href === locationAt(win.location.href, current.state).href &&
    readNativeState()?.peRouterEntry?.id === routerEntryToken(current.state).id;
  const history = createHistory({
    getLocation: () => current,
    getLength: () => win.history.length,
    pushState: (href, state) => write(href, state, true),
    replaceState: (href, state) => write(href, state, false),
    // RouterHistory requires these hooks. Browser traversal belongs to the person.
    go() {},
    back() {},
    forward() {},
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
  guardWrites(
    history,
    () => blockers,
    locationAt,
    () => emit("reject"),
    atNativeAddress,
  );
  browserOwners.set(win, history);
  function beginPop() {
    captureVisit(history);
    const nativeEntry = readNativeState();
    const nextIndex = nativeEntry?.__TSR_index ?? nativeIndex() ?? index();
    const delta = nextIndex - index();
    const next = locationAt(win.location.href, { ...nativeEntry, __TSR_index: nextIndex });
    if (nativeEntry?.peRouterEntry && nativeEntry.__TSR_key) claim(next);
    else stampEntry(next);
    current = next;
    const type = delta === -1 ? "BACK" : delta === 1 ? "FORWARD" : "GO";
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
    destroy() {
      retireOnTraversal();
      history.destroy();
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
  const retireOnTraversal = history.subscribe(({ action }) => {
    if (action.type === "BACK" || action.type === "FORWARD" || action.type === "GO")
      captureVisit(adapter);
  });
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
