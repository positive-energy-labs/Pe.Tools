import type { AdmissionEntry } from "./admission";
import { knobParam, knobReplayUrl, withKnobSearch } from "#/knobs/knob-url";
import { replayKnobs, subscribe } from "@pe/web-kernel/knobs/knobs";
import {
  createBrowserHistory,
  createHistory,
  createMemoryHistory,
  type HistoryLocation,
  type RouterHistory,
} from "@tanstack/react-router";

type EntryToken = Readonly<{
  id: string;
  claimed: true;
  admission?: AdmissionEntry;
}>;
type EntryState = HistoryLocation["state"] & { peRouterEntry?: EntryToken };
export type EntryHistory = RouterHistory & {
  recordAdmission?(entry: AdmissionEntry): void;
};
type EntryEvent = Readonly<{
  kind: "reach" | "PUSH" | "REPLACE" | "BACK" | "FORWARD" | "GO" | "reject";
  href: string;
  token: EntryToken;
  rejectedTraversal?: "BACK" | "FORWARD" | "GO";
}>;

export function routerEntryToken(state: EntryState): EntryToken {
  const token = state.peRouterEntry;
  if (!token) throw Error("Router history must publish a claimed entry token");
  return token;
}

export function reachedRouterEntry(state: EntryState): EntryToken | null {
  return state.peRouterEntry ?? null;
}

// Field provenance is admission's (`AdmissionEntry.own`); the token carries identity only.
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
): EntryHistory {
  const native = win.history;
  const readNativeState = (): EntryState | null => native.state;
  // Dev knobs travel with the browser URL. Route validation and admission see only route fields.
  const locationAt = (href: string, state: EntryState): HistoryLocation => {
    const url = new URL(href, win.location.href);
    const { pathname, search, hash } = import.meta.env.DEV ? withKnobSearch(url) : url;
    return { href: pathname + search + hash, pathname, search, hash, state };
  };
  const browserHref = (href: string) =>
    import.meta.env.DEV ? knobReplayUrl(new URL(href, win.location.href)).href : href;
  if (import.meta.env.DEV) replayKnobs(new URL(win.location.href).searchParams.get(knobParam));
  const previousState = readNativeState();
  // Use TanStack's bootstrap for its scroll-restoration metadata.
  const bootstrap = createBrowserHistory({ window: win });
  let current = import.meta.env.DEV
    ? locationAt(bootstrap.location.href, bootstrap.location.state)
    : bootstrap.location;
  bootstrap.destroy();
  Object.assign(current.state, { ...previousState, ...current.state });
  const nativeIndex = () => win.navigation?.currentEntry?.index;
  current.state.__TSR_index = previousState?.__TSR_index ?? nativeIndex() ?? 0;
  const nativeState = (location: HistoryLocation, token = routerEntryToken(location.state)) => ({
    ...location.state,
    peRouterEntry: token,
  });
  const initialState = nativeState(current, claim(current));
  if (import.meta.env.DEV) native.replaceState(initialState, "", browserHref(current.href));
  else native.replaceState(initialState, "");
  const unsubscribeKnobs = import.meta.env.DEV
    ? subscribe(() => {
        const href = browserHref(win.location.href);
        if (href !== win.location.href) native.replaceState(readNativeState(), "", href);
      })
    : undefined;

  type Blocker = Parameters<RouterHistory["block"]>[0];
  let blockers: Blocker[] = [];
  let expected: { index: number; skip: boolean; go: boolean } | undefined;
  let rollback: { index: number; type: NonNullable<EntryEvent["rejectedTraversal"]> } | undefined;
  let popGeneration = 0;
  const index = () => current.state.__TSR_index;
  const emit = (kind: EntryEvent["kind"], rejectedTraversal?: EntryEvent["rejectedTraversal"]) =>
    trace?.({
      kind,
      href: current.href,
      token: routerEntryToken(current.state),
      rejectedTraversal,
    });
  const move = (delta: number, skip: boolean, go = false) => {
    if (!delta) return;
    expected = { index: index() + delta, skip, go };
    native.go(delta);
  };
  const write = (href: string, state: EntryState, push: boolean) => {
    const next = locationAt(href, { ...state, __TSR_index: index() + Number(push) });
    const token = publish(next, push ? mint() : routerEntryToken(current.state));
    if (push) native.pushState(nativeState(next, token), "", browserHref(href));
    else native.replaceState(nativeState(next, token), "", browserHref(href));
    current = next;
    emit(push ? "PUSH" : "REPLACE");
  };
  const history = createHistory({
    getLocation: () => current,
    getLength: () => native.length,
    pushState: (href, state) => write(href, state, true),
    replaceState: (href, state) => write(href, state, false),
    go: (delta) => move(delta, false, true),
    back: (skip) => move(-1, skip),
    forward: (skip) => move(1, skip),
    createHref: (href) => href,
    notifyOnIndexChange: false,
    getBlockers: () => blockers,
    setBlockers: (next) => {
      blockers = next;
    },
    onBlocked: () => emit("reject"),
    destroy() {
      unsubscribeKnobs?.();
      win.removeEventListener("popstate", pop);
      win.removeEventListener("beforeunload", beforeUnload);
    },
  });
  async function pop() {
    const pending = expected;
    expected = undefined;
    const generation = ++popGeneration;
    const nativeEntry = readNativeState();
    const nextIndex = nativeEntry?.__TSR_index ?? nativeIndex() ?? pending?.index ?? index() - 1;
    if (rollback && rollback.index === nextIndex) {
      const { type } = rollback;
      rollback = undefined;
      emit("reject", type);
      return;
    }
    const next = locationAt(win.location.href, { ...nativeEntry, __TSR_index: nextIndex });
    const delta = nextIndex - index();
    const type = pending?.go || Math.abs(delta) !== 1 ? "GO" : delta < 0 ? "BACK" : "FORWARD";
    if (!pending?.skip) {
      for (const { blockerFn } of blockers) {
        const rejected = await blockerFn({
          currentLocation: current,
          nextLocation: next,
          action: type,
        });
        if (generation !== popGeneration) return;
        if (rejected && delta !== 0) {
          rollback = { index: index(), type };
          native.go(-delta);
          return;
        }
      }
    }
    const nextState: EntryState = next.state;
    const unstamped = !nextState.peRouterEntry;
    const token = claim(next);
    if (import.meta.env.DEV) {
      const href = browserHref(next.href);
      if (unstamped || href !== win.location.href)
        native.replaceState(nativeState(next, token), "", href);
    } else if (unstamped) native.replaceState(nativeState(next, token), "");
    current = next;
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
  win.addEventListener("popstate", pop);
  win.addEventListener("beforeunload", beforeUnload);
  emit("reach");
  return Object.assign(history, {
    recordAdmission(entry: AdmissionEntry) {
      const token = routerEntryToken(current.state);
      if (
        entry === token.admission ||
        entry.token !== token.id ||
        readNativeState()?.peRouterEntry?.id !== entry.token
      )
        return;
      const updated = { ...token, admission: entry };
      native.replaceState(nativeState(current, updated), "");
      publish(current, updated);
    },
  });
}

export function createMemoryEntryHistory(
  options?: Parameters<typeof createMemoryHistory>[0],
): RouterHistory {
  const history = createMemoryHistory(options);
  return {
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
    subscribe(listener) {
      return history.subscribe((event) => {
        claim(event.location);
        listener(event);
      });
    },
  };
}
