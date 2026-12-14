import { staleUnder, type FeedDep, type FeedFact } from "@pe/host-contracts/agent";
import { feed, type FeedClient } from "./feed";

interface LiveReadOptions<TState> {
  readonly initial: TState;
  readonly source?: FeedClient;
  readonly fetch: (signal: AbortSignal, startedSeq: number, current: TState) => Promise<TState>;
  readonly isStale: (state: TState, fact: FeedFact) => boolean;
  readonly project: (state: TState, loading: boolean) => TState;
  readonly isAuthoritative?: (state: TState) => boolean;
  readonly waitReady?: () => Promise<void>;
}

/** Shared seq/deps + failed-first-read staleness predicate for stateless/resource reads. */
export const staleBySeq = (
  s: {
    readonly seq?: number;
    readonly deps: readonly FeedDep[];
    readonly failedAtSeq: number | null;
  },
  fact: FeedFact,
): boolean =>
  s.seq !== undefined
    ? staleUnder({ seq: s.seq, deps: s.deps }, fact)
    : s.failedAtSeq !== null && fact.seq > s.failedAtSeq;

/**
 * Single-use feed-backed live-read engine: owns debt (`dirtyEpoch`/`clearedEpoch`/`arrived`),
 * `AbortController`, `feed.ready()`, `feed.subscribe`, `hold()`/`release()`, and terminal `stop()`.
 * Only a non-aborted, non-held, non-stopped `load()` settlement retires debt; `inflight && isHeld()`
 * is unrepresentable.
 */
export function createLiveRead<TState>({
  initial,
  source = feed,
  fetch,
  isStale,
  project,
  isAuthoritative,
  waitReady,
}: LiveReadOptions<TState>) {
  let state = initial;
  let published = initial;
  const listeners = new Set<() => void>();
  let started = false;
  let stopped = false;
  let inflight: AbortController | null = null;
  let dirtyEpoch = 1;
  let clearedEpoch = 0;
  let arrived: { readonly id: number; readonly fact: FeedFact }[] = [];
  let nextFactId = 0;
  let holds = 0;

  const isHeld = () => holds > 0;
  const hasDebt = (s: TState) =>
    dirtyEpoch > clearedEpoch || arrived.some((e) => isStale(s, e.fact));
  const publish = (next: TState) => {
    if (stopped || Object.is(published, next)) return;
    published = next;
    for (const listener of listeners) listener();
  };
  const abortInflight = () => {
    inflight?.abort();
    inflight = null;
  };

  const load = async () => {
    if (stopped || isHeld()) return;
    const ctrl = (inflight = new AbortController());
    try {
      await (waitReady ? waitReady() : source.ready());
      if (stopped || ctrl.signal.aborted || isHeld()) return;
      const snap = { epoch: dirtyEpoch, factId: nextFactId, startedSeq: source.seq ?? 0 };
      const next = await fetch(ctrl.signal, snap.startedSeq, state);
      if (stopped || ctrl.signal.aborted || isHeld()) return;
      inflight = null;
      if (isAuthoritative && !isAuthoritative(next)) {
        state = next;
        publish(project(next, false));
        return;
      }
      clearedEpoch = Math.max(clearedEpoch, snap.epoch);
      arrived = arrived.filter((e) => e.id > snap.factId && isStale(next, e.fact));
      state = next;
      if (hasDebt(next)) reconcile();
      else publish(project(next, false));
    } catch {
      // Non-abort errors fold into TState in `fetch`; abort/throw retires zero debt.
    } finally {
      if (inflight === ctrl) inflight = null;
    }
  };

  const reconcile = () => {
    if (stopped || isHeld() || inflight) return;
    arrived = arrived.filter((e) => isStale(state, e.fact));
    if (!hasDebt(state)) return;
    publish(project(state, true));
    void load();
  };

  const invalidate = () => {
    if (stopped) return;
    dirtyEpoch += 1;
    if (isHeld()) publish(project(state, true));
    else reconcile();
  };

  return {
    get: () => published,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    start() {
      if (stopped || started) return () => {};
      started = true;
      const release = source.subscribe({
        fact(fact) {
          if (stopped) return;
          if (inflight || isHeld() || isStale(state, fact))
            arrived.push({ id: ++nextFactId, fact });
          if (isHeld()) {
            if (hasDebt(state)) publish(project(state, true));
          } else if (!inflight) reconcile();
        },
        gap: invalidate,
      });
      reconcile();
      return () => {
        if (stopped) return;
        stopped = true;
        release();
        abortInflight();
      };
    },
    invalidate,
    refresh() {
      if (stopped) return;
      abortInflight();
      invalidate();
    },
    hold() {
      if (stopped) return () => {};
      holds += 1;
      abortInflight();
      let released = false;
      return () => {
        if (released || stopped) return;
        released = true;
        holds -= 1;
        if (!isHeld()) reconcile();
      };
    },
    commit(next: TState) {
      if (stopped) return;
      abortInflight();
      arrived = arrived.filter((e) => isStale(next, e.fact));
      state = next;
      if (!isHeld() && hasDebt(next)) reconcile();
      else publish(project(next, hasDebt(next)));
    },
  };
}

/** StrictMode-safe mount bridge: each effect mount creates and starts a fresh single-use instance. */
export function mountable<
  TState,
  T extends { get(): TState; subscribe(l: () => void): () => void; start(): () => void },
>(initial: TState, create: () => T) {
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((l) => l());
  let active: T | null = null;
  return {
    current: () => active,
    get: () => (active ? active.get() : initial),
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    mount: () => {
      const next = (active = create());
      const unsub = next.subscribe(notify);
      const stop = next.start();
      notify();
      return () => {
        stop();
        unsub();
        if (active === next) active = null;
      };
    },
  };
}
