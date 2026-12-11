/**
 * The stateless read door (Seam 1): `reads.value` answers `{value, seq, deps, ranOn, evaluation}`
 * and keeps nothing per reader. `seq` is the last fact committed before the read evaluated; a reader
 * re-reads when a later fact names one of its `deps`. Only a committed fact moves a read: there is no
 * invalidation and no cache of completed reads.
 */
import {
  feedDep,
  type FeedDep,
  type HostFactEntry,
  type StatelessRead,
} from "@pe/host-contracts/agent";
import { InvalidRead } from "@pe/host-internal/read-errors";
import {
  declaredDep,
  evaluate,
  leafDeps,
  RefreshNeeded,
  type InputPort,
  type Read,
  type Value,
} from "@pe/host-internal/reads/evaluator";
import { flight, type DemandLease, type Flight } from "@pe/runtime";
import { feedEventOf } from "../feed.ts";
import type { HostFacts } from "../host-facts.ts";

/** Deps the clock remembers; past them it keeps only the seq it has forgotten up to. */
const CLOCK_DEPS = 4096;
/** A read whose input moved mid-evaluation runs again this many times before it refuses. */
const RETRIES = 2;

/**
 * The seq of the last fact naming each dep: a leaf's revision. The evaluator fences each input with
 * it, so a fact that lands while a read is running refuses the Value it would have sealed.
 */
export function depClock(facts: Pick<HostFacts, "subscribe"> | undefined) {
  const moved = new Map<FeedDep, number>();
  // Insertion order is seq order, so the oldest entry goes first and the floor only rises.
  let evictedFloor = 0;
  const stop = facts?.subscribe((entry: HostFactEntry) => {
    const dep = feedEventOf(entry.event)?.dep;
    if (!dep) return;
    moved.delete(dep);
    moved.set(dep, entry.seq);
    if (moved.size <= CLOCK_DEPS) return;
    const [oldest, at] = moved.entries().next().value!;
    moved.delete(oldest);
    evictedFloor = at;
  });
  return {
    revision: ((name, args) =>
      Math.max(
        0,
        ...leafDeps(declaredDep(name), args, name).map((dep) => moved.get(dep) ?? 0),
      )) satisfies InputPort["revision"],
    /** A fact after `seq` named one of `deps`; before the forgotten floor, any dep may have moved. */
    moved: (seq: number, deps: readonly FeedDep[]) =>
      seq < evictedFloor || deps.some((dep) => (moved.get(dep) ?? 0) > seq),
    close: () => stop?.(),
  };
}

/**
 * One evaluation's inputs. `attempt` begins a run over them: a run retried after a race starts
 * from nothing the raced run observed (the document opening its native replies confirmed).
 */
export type LanePort = InputPort & { readonly attempt?: () => void };
type Shared = { readonly seq: number; readonly flight: Flight<Value<unknown>> };
/**
 * The inputs one evaluation takes, opened by the evaluation itself: a shared run outlives the caller
 * that started it, so it never borrows that caller's input context. `close` runs when it settles.
 */
export type ReadLane = (signal: AbortSignal) => Promise<{
  readonly port: LanePort;
  readonly close?: () => Promise<void>;
}>;

/**
 * Equal reads in flight at the same `seq` share one evaluation. A later fact starts a new one, and
 * the run stops when every waiter has gone. A read still raced past its retries refuses with the
 * `seq` and `deps` it took, so its reader re-reads on the fact that raced it.
 */
export function readDoor(options: {
  /** The last committed fact; 0 on a lane with no facts (a recording). */
  readonly last: () => number;
  /**
   * A refusal raced by a `machine` input: the Machine's next sample publishes its retry fact. Any
   * other input moves only on a committed fact, which already names the dep the refusal carries.
   */
  readonly raced?: () => void;
}) {
  const flights = new Map<string, Shared>();
  return async function read<I>(
    /** Who may share this evaluation: the read, its args, the caller and its input lane. */
    share: string,
    definition: Read<I, unknown>,
    args: I,
    lane: ReadLane,
    signal: AbortSignal,
  ): Promise<{ answer: StatelessRead; value: Value<unknown> }> {
    // Read before evaluating, never after: a fact committed while the read runs is after `seq`.
    const seq = options.last();
    let shared = flights.get(share);
    let lease: DemandLease | undefined;
    if (shared?.seq === seq)
      try {
        lease = shared.flight.join();
      } catch {
        // A retiring flight refuses the join; this read runs on its own.
      }
    if (!lease) {
      const run = async (abort: AbortSignal) => {
        const { port, close } = await lane(abort);
        const traced = new Map<string, Set<FeedDep>>();
        try {
          return await settle(definition, args, port, abort, RETRIES, traced);
        } catch (error) {
          if (!(error instanceof RefreshNeeded)) throw error;
          const deps = new Set([...traced.values()].flatMap((taken) => [...taken]));
          const raced = error.input ? traced.get(error.input) : deps;
          if (raced?.has(feedDep.machine)) options.raced?.();
          throw new InvalidRead({
            message: error.message,
            status: 409,
            problem: "read.refresh-needed",
            read: { seq, deps: [...deps].sort() },
          });
        } finally {
          await close?.();
        }
      };
      const made: Shared = { seq, flight: flight(run) };
      shared = made;
      lease = made.flight.join();
      flights.set(share, made);
      void made.flight.result
        .finally(() => flights.get(share) === made && flights.delete(share))
        .catch(() => {});
    }
    const release = lease.release.bind(lease);
    try {
      const value = await Promise.race([
        shared!.flight.result,
        new Promise<never>((_, reject) => {
          const stop = () => reject(signal.reason ?? Error("The read was released"));
          if (signal.aborted) stop();
          else signal.addEventListener("abort", stop, { once: true });
        }),
      ]);
      return { answer: answerOf(value, shared!.seq), value };
    } finally {
      release();
    }
  };
}

async function settle<I>(
  definition: Read<I, unknown>,
  args: I,
  port: LanePort,
  signal: AbortSignal,
  left: number,
  /** Each input's deps as taken: what a refusal carries, and whether `machine` raced it. */
  traced: Map<string, Set<FeedDep>>,
): Promise<Value<unknown>> {
  const take: InputPort["take"] = (name, raw, context, _signal, demand, label) => {
    signal.throwIfAborted();
    const taken = traced.get(name) ?? traced.set(name, new Set()).get(name)!;
    for (const dep of leafDeps(declaredDep(name), raw, name)) taken.add(dep);
    return port.take(name, raw, context, signal, demand, label);
  };
  port.attempt?.();
  try {
    // `origin` stays live: the evaluation seals it after its native inputs named their opening.
    return await evaluate(definition, args, {
      ...port,
      take,
      get origin() {
        return port.origin;
      },
    });
  } catch (error) {
    if (!(error instanceof RefreshNeeded) || !left || signal.aborted) throw error;
    return settle(definition, args, port, signal, left - 1, traced);
  }
}

/** A Value with a refused or unknown part is not the answer asked for: the read refuses with why. */
function answerOf(value: Value<unknown>, seq: number): StatelessRead {
  const { refused, unknown } = value.coverage;
  if (refused.length || unknown.length)
    throw new InvalidRead({
      message:
        [
          ...refused.map((part) => part.reason),
          ...(unknown.length ? [`Coverage unknown for ${unknown.join(", ")}`] : []),
        ].join("; ") || "The read is incomplete",
      status: 409,
      problem: "read.coverage",
    });
  return {
    value: value.data,
    seq,
    deps: [...value.deps],
    ranOn: value.origin,
    evaluation: value.evaluation,
  };
}
