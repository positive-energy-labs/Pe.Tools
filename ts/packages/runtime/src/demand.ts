/**
 * The host's one read-demand cell: a refcounted shared run, aborted when its last holder leaves.
 * `flight` runs once; `Demand.observe` keeps one cell per key and reruns it when notified
 * mid-run (dirty-rerun). Polling waits for settlement. Capacity gates and completed-read reuse
 * are layers above this, never flags on it.
 */
export type DemandValue<A> = { value: A } | { error: string };

/** Idempotent. The final release aborts the run's signal only; it never detaches a write. */
export interface DemandLease {
  release(): void;
}

/** A single shared run: its result and a lease on it. */
export interface Flight<T> {
  readonly result: Promise<T>;
  /** Refuses a retiring or settled flight, or one `admits` closed. */
  join(): DemandLease;
}

const retired = () => new Error("Read owner is stopped or settling");

/** One run shared by every joiner. `admits` closes it to new joiners (an owner that stopped). */
export function flight<T>(
  run: (signal: AbortSignal) => Promise<T>,
  admits: () => boolean = () => true,
): Flight<T> {
  const lifetime = new AbortController();
  let terminal = false,
    holders = 0;
  // Defer execution so a synchronous throw follows the same settlement path as a rejection.
  const result = Promise.resolve().then(() => run(lifetime.signal));
  const finish = () => void (terminal = true);
  result.then(finish, finish);
  return {
    result,
    join() {
      if (lifetime.signal.aborted || terminal || !admits()) throw retired();
      holders++;
      let released = false;
      return {
        release() {
          if (released) return;
          released = true;
          // This signal belongs only to the read. Submitted writes and required cleanup
          // retain their existing owner; never route this through parent Stop.
          if (--holders === 0 && !terminal) lifetime.abort();
        },
      };
    },
  };
}

/** One key's cell: every observer of a key attaches to the same lifetime. */
interface Cell<A> {
  attach(listener: (value: DemandValue<A>) => void): () => void;
}

/** Active read lifetimes only. Each owner holds its own instance; no persisted or cached truth. */
export class Demand {
  private readonly cells = new Map<string, Cell<unknown>>();

  observe<A>(
    key: string,
    read: (signal: AbortSignal) => Promise<A>,
    subscribe: (notify: () => void) => () => void,
    listener: (value: DemandValue<A>) => void,
    pollMs?: number,
  ): () => void {
    // The one erasure: a key names one reader, so one value type.
    const cell =
      (this.cells.get(key) as Cell<A> | undefined) ?? this.open(key, read, subscribe, pollMs);
    return cell.attach(listener);
  }

  private open<A>(
    key: string,
    read: (signal: AbortSignal) => Promise<A>,
    subscribe: (notify: () => void) => () => void,
    pollMs?: number,
  ): Cell<A> {
    const lifetime = new AbortController();
    // One entry per attach, so one callback attached twice is held twice.
    const listeners = new Map<object, (value: DemandValue<A>) => void>();
    let running = false;
    let dirty = false;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      dirty = true;
      if (running || lifetime.signal.aborted) return;
      clearTimeout(pollTimer);
      pollTimer = undefined;
      running = true;
      void Promise.resolve().then(async () => {
        try {
          while (dirty && !lifetime.signal.aborted) {
            dirty = false;
            let result: DemandValue<A>;
            try {
              result = { value: await read(lifetime.signal) };
            } catch (error) {
              result = { error: error instanceof Error ? error.message : String(error) };
            }
            // A notification during the read invalidates that acquisition, including failures.
            if (dirty || lifetime.signal.aborted) continue;
            for (const accept of listeners.values()) accept(result);
          }
        } finally {
          running = false;
          if (pollMs && !lifetime.signal.aborted) pollTimer = setTimeout(refresh, pollMs);
        }
      });
    };
    // Register first: updates racing initial acquisition use the same ordering point.
    const unsubscribe = subscribe(refresh);
    const cell: Cell<A> = {
      attach: (listener) => {
        const token = {};
        listeners.set(token, listener);
        // Every attach reacquires, including reconnects that join another active observer.
        refresh();
        return () => {
          // Idempotent: a handle released twice releases only its own attachment.
          if (!listeners.delete(token)) return;
          if (listeners.size === 0 && this.cells.get(key) === cell) {
            this.cells.delete(key);
            clearTimeout(pollTimer);
            lifetime.abort();
            unsubscribe();
          }
        };
      },
    };
    this.cells.set(key, cell);
    return cell;
  }
}
