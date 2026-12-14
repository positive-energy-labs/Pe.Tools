import { staleUnder, type FeedDep, type FeedFact } from "@pe/host-contracts/agent";
import { feed, type FeedClient } from "./feed";

interface LiveReadUpdate<TState> {
  readonly state: TState;
  readonly seq?: number;
  readonly deps?: readonly FeedDep[];
  /** True when a read failed without authoritative `{ seq, deps }`, enabling failed-first-read recovery. */
  readonly failed?: boolean;
}

interface LiveReadOptions<TState> {
  readonly initial: TState;
  readonly source?: FeedClient;
  readonly load: (signal: AbortSignal, current: TState) => Promise<LiveReadUpdate<TState>>;
  readonly waitForReady?: () => boolean;
  readonly onStart?: (current: TState) => TState | undefined;
  readonly onReloading?: (next: TState) => TState;
  readonly isHeld?: () => boolean;
  readonly isStale?: (fact: FeedFact, state: TState) => boolean;
}

export interface LiveReadEngine<TState> {
  readonly get: () => TState;
  readonly subscribe: (listener: () => void) => () => void;
  readonly start: () => () => void;
  readonly reload: () => void;
  readonly commit: (next: TState) => void;
  readonly flush: () => void;
}

/**
 * Shared feed-backed live-read engine: owns `AbortController`, `feed.ready()`, `feed.subscribe`,
 * buffered `arrived`/`missed` facts while inflight or held, `staleUnder` invalidation,
 * failed-first-read recovery, and reload scheduling.
 */
export function createLiveRead<TState>(options: LiveReadOptions<TState>): LiveReadEngine<TState> {
  const source = options.source ?? feed;
  let state = options.initial;
  const listeners = new Set<() => void>();
  let inflight: AbortController | null = null;
  let arrived: FeedFact[] = [];
  let missed = false;
  let seq: number | undefined;
  let deps: readonly FeedDep[] = [];
  let failedAtSeq: number | null = null;

  const publish = (next: TState) => {
    if (Object.is(state, next)) return;
    state = next;
    for (const listener of listeners) listener();
  };

  const checkStale = (fact: FeedFact, held: TState): boolean =>
    options.isStale
      ? options.isStale(fact, held)
      : seq !== undefined
        ? staleUnder({ seq, deps }, fact)
        : failedAtSeq !== null && fact.seq > failedAtSeq;

  const settle = (update: LiveReadUpdate<TState>, startedSeq?: number) => {
    inflight = null;
    if (update.seq !== undefined && update.deps !== undefined) {
      seq = update.seq;
      deps = update.deps;
      failedAtSeq = null;
    } else if (update.failed && seq === undefined && startedSeq !== undefined) {
      failedAtSeq = startedSeq;
    }
    if (options.isHeld?.()) {
      publish(update.state);
      return;
    }
    const again = missed || arrived.some((fact) => checkStale(fact, update.state));
    arrived = [];
    missed = false;
    publish(again && options.onReloading ? options.onReloading(update.state) : update.state);
    if (again) reload();
  };

  const reload = () => {
    inflight?.abort();
    const controller = (inflight = new AbortController());
    const started = options.onStart?.(state);
    if (started !== undefined) publish(started);
    const wait = options.waitForReady?.() === false ? Promise.resolve() : source.ready();
    let startedSeq = 0;
    void wait
      .then(() => {
        if (controller.signal.aborted) return undefined;
        startedSeq = source.seq ?? 0;
        return options.load(controller.signal, state);
      })
      .then((update) => {
        if (!update || controller.signal.aborted) return;
        settle(update, startedSeq);
      });
  };

  return {
    get: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    start() {
      const release = source.subscribe({
        fact(fact) {
          if (inflight || options.isHeld?.()) arrived.push(fact);
          else if (checkStale(fact, state)) reload();
        },
        gap() {
          if (inflight || options.isHeld?.()) missed = true;
          else reload();
        },
      });
      reload();
      return () => {
        release();
        inflight?.abort();
        inflight = null;
      };
    },
    reload,
    commit(next) {
      inflight?.abort();
      settle({ state: next });
    },
    flush() {
      if (!inflight && !options.isHeld?.() && (missed || arrived.length > 0)) settle({ state });
    },
  };
}
