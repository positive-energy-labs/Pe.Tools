import type { FeedFact } from "@pe/host-contracts/agent";
import type { FeedClient } from "./feed-client";

export interface Snapshot<T> {
  /** The last value read; kept while a newer read is in flight or failed. */
  readonly value: T | undefined;
  readonly error: string | null;
  readonly loading: boolean;
}

/**
 * One host snapshot kept current by the feed: read it, read it again when a fact puts it out of
 * date or the feed reports a gap. Reads never overlap and writes run one at a time; a fact that
 * arrives during either is judged against the value it returns, so a write's own echo costs no read.
 */
export function feedSnapshot<T>(options: {
  readonly feed: FeedClient;
  readonly load: (signal: AbortSignal) => Promise<T>;
  /** Whether this fact puts `held` out of date. */
  readonly stale: (fact: FeedFact, held: T | undefined) => boolean;
}) {
  let state: Snapshot<T> = { value: undefined, error: null, loading: true };
  const listeners = new Set<() => void>();
  let running: AbortController | undefined;
  let writes = 0;
  let written: Promise<unknown> = Promise.resolve();
  let arrived: FeedFact[] = [];
  let missed = false;
  const publish = (next: Snapshot<T>) => {
    state = next;
    for (const listener of listeners) listener();
  };
  /** Adopt `value`, unless a fact that arrived while it was read already put it out of date. */
  const settle = (next: Pick<Snapshot<T>, "value" | "error">) => {
    running = undefined;
    const again = missed || arrived.some((fact) => options.stale(fact, next.value));
    arrived = [];
    missed = false;
    publish({ ...next, loading: again });
    if (again) reload();
  };
  const reload = () => {
    running?.abort();
    const controller = (running = new AbortController());
    if (!state.loading) publish({ ...state, loading: true });
    // Read once the stream is live, so no fact falls between this read and the stream's start.
    void options.feed
      .ready()
      .then(() => options.load(controller.signal))
      .then(
        (value) => controller.signal.aborted || settle({ value, error: null }),
        (error: unknown) =>
          controller.signal.aborted ||
          settle({
            value: state.value,
            error: error instanceof Error ? error.message : String(error),
          }),
      );
  };
  return {
    get: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    reload,
    /** Send one write after the writes before it. A `value` it answers replaces the snapshot. */
    write: <R>(
      send: (held: T | undefined) => Promise<{ readonly result: R; readonly value?: T }>,
    ): Promise<R> => {
      writes += 1;
      const sent = written.then(() => send(state.value));
      written = sent
        .then(
          (answer) => answer.value,
          () => undefined,
        )
        .then((value) => {
          writes -= 1;
          if (value !== undefined) running?.abort();
          if (value !== undefined) settle({ value, error: null });
          else if (!running) settle(state);
        });
      return written.then(() => sent).then((answer) => answer.result);
    },
    /** Subscribe to the feed and read; the returned release stops both. */
    start: () => {
      const release = options.feed.subscribe({
        fact(fact) {
          if (running || writes) arrived.push(fact);
          else if (options.stale(fact, state.value)) reload();
        },
        gap() {
          if (running || writes) missed = true;
          else reload();
        },
      });
      reload();
      return () => {
        release();
        running?.abort();
        running = undefined;
      };
    },
  };
}
