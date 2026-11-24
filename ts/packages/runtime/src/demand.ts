/**
 * The host's one read-demand cell: a refcounted shared run, aborted when its last holder leaves.
 * `flight` runs once; `Demand.observe` keeps one cell per key and reruns it when notified
 * mid-run (dirty-rerun). Capacity gates and completed-read reuse are layers above this, never
 * flags on it.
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

/** Active read lifetimes only. Each owner holds its own instance; no persisted or cached truth. */
export class Demand {
  private readonly cells = new Map<
    string,
    { listeners: Set<(value: DemandValue<unknown>) => void>; refresh(): void; close(): void }
  >();

  observe<A>(
    key: string,
    read: (signal: AbortSignal) => Promise<A>,
    subscribe: (notify: () => void) => () => void,
    listener: (value: DemandValue<A>) => void,
  ): () => void {
    let cell = this.cells.get(key);
    if (!cell) {
      const lifetime = new AbortController();
      const listeners = new Set<(value: DemandValue<unknown>) => void>();
      let running = false;
      let dirty = false;
      const refresh = () => {
        dirty = true;
        if (running || lifetime.signal.aborted) return;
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
              for (const accept of listeners) accept(result);
            }
          } finally {
            running = false;
          }
        });
      };
      // Register first: updates racing initial acquisition use the same ordering point.
      const unsubscribe = subscribe(refresh);
      cell = {
        listeners,
        refresh,
        close: () => {
          lifetime.abort();
          unsubscribe();
        },
      };
      this.cells.set(key, cell);
    }
    const accept = listener as (value: DemandValue<unknown>) => void;
    const entry = cell;
    entry.listeners.add(accept);
    // Every attach reacquires, including reconnects that join another active observer.
    entry.refresh();
    return () => {
      entry.listeners.delete(accept);
      if (entry.listeners.size === 0 && this.cells.get(key) === entry) {
        this.cells.delete(key);
        entry.close();
      }
    };
  }
}
