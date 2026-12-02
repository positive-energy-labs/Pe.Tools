import type { HistoryLocation, RouterHistory } from "@tanstack/react-router";

export type AddressHistory = Pick<RouterHistory, "location" | "subscribe" | "block">;
type VisitSource = { readonly location: unknown };
type Generation = {
  value: number;
  landed: number;
  managed: boolean;
  destroyed?: boolean;
  requested?: number;
};
const generations = new WeakMap<VisitSource, Generation>();
export const generation = (source: VisitSource) => {
  let state = generations.get(source);
  if (!state) generations.set(source, (state = { value: 0, landed: 0, managed: false }));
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
  const current = () =>
    !state.destroyed && state.value === value && (state.managed || location === source.location);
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

export type AddressJob = () => void | Promise<void>;
export function addressQueue() {
  const waiting: AddressJob[] = [];
  let running = false;
  let cancelled = false;
  function drain() {
    if (running || cancelled) return;
    const job = waiting.shift();
    if (!job) return;
    running = true;
    const finish = () => {
      running = false;
      drain();
    };
    const failed = (error: unknown) => {
      console.error("Queued browser address change failed", error);
      finish();
    };
    let result: void | Promise<void>;
    try {
      result = job();
    } catch (error) {
      failed(error);
      return;
    }
    if (result) void result.then(finish, failed);
    else finish();
  }
  return {
    enqueue(job: AddressJob) {
      if (cancelled) return;
      waiting.push(job);
      drain();
    },
    cancel() {
      cancelled = true;
      waiting.length = 0;
    },
  };
}

export type EntryToken = Readonly<{
  id: string;
  claimed: true;
}>;
export type EntryState = HistoryLocation["state"] & {
  peRouterEntry?: EntryToken;
  peHistoryBranch?: string;
};
export function routerEntryToken(state: EntryState): EntryToken {
  const token = state.peRouterEntry;
  if (!token) throw Error("Router history must publish a claimed entry token");
  return token;
}

export function reachedRouterEntry(state: EntryState): EntryToken | null {
  return state.peRouterEntry ?? null;
}

export const mint = (): EntryToken => ({
  id: crypto.getRandomValues(new Uint32Array(4)).join("-"),
  claimed: true,
});

export function publish(location: HistoryLocation, token: EntryToken): EntryToken {
  // Router Core compares enumerable user state to decide whether a commit is a no-op.
  Object.defineProperty(location.state, "peRouterEntry", {
    value: token,
    configurable: true,
    enumerable: false,
    writable: false,
  });
  return token;
}

export function claim(location: HistoryLocation): EntryToken {
  const state: EntryState = location.state;
  return publish(location, state.peRouterEntry ?? mint());
}

export type EntryEvent = Readonly<{
  kind: "reach" | "PUSH" | "REPLACE" | "BACK" | "FORWARD" | "GO" | "reject";
  href: string;
  token: EntryToken;
  rejectedTraversal?: "BACK" | "FORWARD" | "GO";
}>;
