/**
 * Portable Effect `ReadDoor` (ADR 0072, Seam 3).
 *
 * Invariants:
 * - Read handlers run strictly under `ReadR` (zero write tags in requirement `R`).
 * - Leaf services record canonical `FeedDep`s into a fiber-scoped `Ref` via `FeedDeps`.
 * - Shared flights are keyed by `(readKey, canonicalArgs, caller, seq)` via `Deferred` + `Scope`
 *   and return `Flight<A> = { value, deps }` so concurrent/late joiners receive every dep.
 * - `FactClock` drift retries up to `maxRetries` times, then fails `409 read.refresh-needed`.
 * - A `saved` selection answers solely through `DesignSelectionResolver` with zero live re-reads.
 * - Each live answer's consumed leaf inputs (exact Work revision + content SHA, observations) are
 *   frozen onto the publication it keeps, apart from the Work a point captures later.
 * - `nested(handle, input)` joins the shared flight and merges its deps and inputs into the caller's.
 */
import {
  canonicalRouteInput,
  documentKeySchema,
  type DocumentKey,
  type FeedDep,
  type StatelessRead,
} from "@pe/host-contracts/agent";
import { type ConsumedInputs } from "../selection/schema.ts";
import { Context, Deferred, Effect, Exit, Layer, Scope } from "effect";
import { RequestIdentity } from "../ports.ts";
import {
  CheckpointHistory,
  FeedDeps,
  HeavyReadCache,
  HomeRead,
  NestedRead,
  ProductFileRead,
  ReadDoor,
  Refused,
  RevitRead,
  WorkRead,
  type ConsumedInput,
  type Flight,
  type ReadSource,
} from "../services.ts";
import { DesignSelectionResolver } from "../selection/resolver.ts";
import { sha256Hex } from "../sha256.ts";
import { FactClock } from "./fact-clock.ts";
import { collectFeedDeps } from "./feed-deps.ts";
import { ReadRegistry, executeRead, type RegisteredRead } from "./registry.ts";

/** Bounded retry count when a dep moves mid-evaluation before refusing `409 read.refresh-needed`. */
export const ReadDoorMaxRetries = Context.Reference<number>("pe/ReadDoorMaxRetries", {
  defaultValue: () => 2,
});

interface SharedFlight<A> {
  readonly deferred: Deferred.Deferred<Flight<A>, Refused>;
  readonly scope: Scope.Closeable;
  waiters: number;
  settled: boolean;
}

const canonicalArgsOf = (args: unknown): string => canonicalRouteInput(args ?? {});

const documentKeyOf = (args: unknown): DocumentKey | null => {
  if (typeof args !== "object" || args === null) return null;
  const record = args as Record<string, unknown>;
  const raw = record.target ?? record.document;
  if (typeof raw === "string") {
    const parsed = documentKeySchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  }
  if (
    typeof raw === "object" &&
    raw !== null &&
    "kind" in raw &&
    raw.kind === "document" &&
    "key" in raw
  ) {
    const parsed = documentKeySchema.safeParse((raw as { key?: unknown }).key);
    return parsed.success ? parsed.data : null;
  }
  return null;
};

/** The frozen refs of what one answer consumed, and the Work bytes the seal must persist first. */
const frozen = (inputs: ReadonlyArray<ConsumedInput>) => {
  const refs: ConsumedInputs = { work: [], observations: [] };
  const retained: Uint8Array[] = [];
  for (const input of inputs)
    if (input.kind === "work") {
      refs.work.push(input.ref);
      retained.push(input.bytes);
    } else refs.observations.push(input.ref);
  return { refs, retained };
};

/**
 * Live `ReadDoor` Layer: owns flight dedupe, fiber-scoped `FeedDeps`, `FactClock` drift fencing,
 * and saved sides through `DesignSelectionResolver`. Holds all mutable flight state in its closure.
 */
export const ReadDoorLive: Layer.Layer<
  ReadDoor,
  never,
  | RevitRead
  | WorkRead
  | HomeRead
  | HeavyReadCache
  | CheckpointHistory
  | DesignSelectionResolver
  | FactClock
  | ReadRegistry
> = Layer.effect(
  ReadDoor,
  Effect.gen(function* () {
    const revitRead = yield* RevitRead;
    const workRead = yield* WorkRead;
    const homeRead = yield* HomeRead;
    const heavyCache = yield* HeavyReadCache;
    const history = yield* CheckpointHistory;
    const selections = yield* DesignSelectionResolver;
    const factClock = yield* FactClock;
    const file = yield* ProductFileRead;
    const registry = yield* ReadRegistry;
    const maxRetries = yield* ReadDoorMaxRetries;

    // Closure-owned per-instance flight table: keyed by `(readKey, canonicalArgs, caller, seq)`.
    const flights = new Map<string, SharedFlight<unknown>>();

    // Law 3: tear down any in-flight shared scopes when the ReadDoor layer scope closes.
    yield* Effect.addFinalizer(() =>
      Effect.forEach(
        [...flights.values()],
        (active) => {
          active.settled = true;
          return Scope.close(active.scope, Exit.interrupt());
        },
        { discard: true },
      ).pipe(Effect.ensuring(Effect.sync(() => flights.clear()))),
    );

    const runSharedFlight = <I, O>(
      definition: RegisteredRead<I, O>,
      input: I,
      canonicalArgs: string,
      seq: number,
    ): Effect.Effect<Flight<O>, Refused, RequestIdentity> =>
      Effect.gen(function* () {
        const identity = yield* RequestIdentity;
        const callerKey = canonicalRouteInput(identity.caller);
        const flightKey = sha256Hex(
          canonicalRouteInput([definition.key, canonicalArgs, callerKey, seq]),
        );

        const acquire = Effect.gen(function* () {
          let entry = flights.get(flightKey) as SharedFlight<O> | undefined;

          if (!entry || entry.settled) {
            const scope = yield* Scope.make();
            const deferred = yield* Deferred.make<Flight<O>, Refused>();
            const created: SharedFlight<O> = {
              deferred,
              scope,
              waiters: 1,
              settled: false,
            };
            flights.set(flightKey, created as SharedFlight<unknown>);
            entry = created;

            const evaluation: Effect.Effect<Flight<O>, Refused> = collectFeedDeps(
              executeRead(definition, input),
            ).pipe(
              Effect.provideService(NestedRead, { get: nested }),
              Effect.provideService(ProductFileRead, file),
              Effect.provideService(RevitRead, revitRead),
              Effect.provideService(WorkRead, workRead),
              Effect.provideService(HomeRead, homeRead),
              Effect.provideService(HeavyReadCache, heavyCache),
              Effect.provideService(RequestIdentity, identity),
              // Law 7: settle the shared waiter on every exit (success, failure, defect, interrupt).
              Effect.onExit((exit) =>
                Effect.sync(() => {
                  created.settled = true;
                  if (flights.get(flightKey) === (created as SharedFlight<unknown>)) {
                    flights.delete(flightKey);
                  }
                }).pipe(Effect.andThen(Deferred.done(created.deferred, exit)), Effect.asVoid),
              ),
            );

            // Fork into the flight's own scope so it outlives the starter if another waiter stays.
            yield* Effect.forkIn(evaluation, created.scope, { startImmediately: true });
          } else {
            entry.waiters += 1;
          }

          return entry;
        });

        const release = (active: SharedFlight<O>) =>
          Effect.suspend(() => {
            active.waiters -= 1;
            if (active.waiters <= 0) {
              if (flights.get(flightKey) === (active as SharedFlight<unknown>)) {
                flights.delete(flightKey);
              }
              const wasSettled = active.settled;
              active.settled = true;
              return Scope.close(active.scope, wasSettled ? Exit.void : Exit.interrupt());
            }
            return Effect.void;
          });

        // Atomic acquire/release: interruption at any point after join/fork ALWAYS releases the waiter.
        return yield* Effect.acquireUseRelease(
          acquire,
          (active) => Deferred.await(active.deferred),
          release,
        );
      });

    const value: ReadDoor["Service"]["value"] = Effect.fn("ReadDoor.value")(function* (request) {
      const definition = registry.get(request.read);
      let normalizedArgs: unknown = request.args;
      if (definition?.input) {
        const parsed = definition.input.safeParse(request.args);
        if (parsed.success) {
          normalizedArgs = parsed.data;
        } else if (request.selection?.intent !== "saved") {
          return yield* new Refused({
            problem: "read.input",
            status: 400,
            message: parsed.error.issues.map((i) => i.message).join("; ") || "Invalid read args.",
          });
        }
      }
      const normalizedCanonical = canonicalArgsOf(normalizedArgs);

      const docKey = documentKeyOf(normalizedArgs);
      const { selection } = request;
      if (selection && docKey && docKey !== selection.document)
        return yield* new Refused({
          problem: "selection.document-mismatch",
          status: 409,
          message: `'${request.read}' reads another document than its selection.`,
        });
      // A saved side answers solely from its point: zero live re-reads.
      if (selection?.intent === "saved") {
        const argsKeys = [
          normalizedCanonical,
          canonicalArgsOf(request.args),
          sha256Hex(canonicalRouteInput([request.read, normalizedArgs ?? {}])),
          sha256Hex(canonicalRouteInput([request.read, request.args ?? {}])),
        ];
        const saved = yield* selections.savedAnswer(selection, request.read, argsKeys);
        return saved.answer;
      }

      if (!definition) {
        return yield* new Refused({
          problem: "read.input",
          status: 400,
          message: `Host read is not registered: ${request.read}`,
        });
      }

      let lastDeps: ReadonlyArray<FeedDep> = [];
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        // Capture both cursors strictly BEFORE evaluating:
        // - `seq` (internal FactClock) fences every in-flight drift across fleet/content/homes/work.
        // - `feedSeq` (`host_fact` max seq) is returned on the answer so every future `/feed` fact
        //   carries `fact.seq > held.seq` (P-064).
        const seq = yield* factClock.last;
        const feedSeq = yield* factClock.externalSeq;
        const attemptResult = yield* Effect.result(
          runSharedFlight(definition, normalizedArgs, normalizedCanonical, seq),
        );
        if (attemptResult._tag === "Failure") {
          // A product can witness native version drift before the feed publishes its fact.
          if (attemptResult.failure.problem === "read.refresh-needed" && attempt < maxRetries)
            continue;
          return yield* attemptResult.failure;
        }
        const flight = attemptResult.success;
        lastDeps = flight.deps;
        const drifted = yield* factClock.moved(seq, flight.deps);
        if (!drifted) {
          const evaluation = sha256Hex(
            canonicalRouteInput([request.read, normalizedCanonical, flight.deps, flight.value]),
          );
          const answer: StatelessRead = {
            value: flight.value,
            seq: feedSeq,
            deps: [...flight.deps],
            ranOn: { kind: "live", capturing: false },
            evaluation,
          };
          // Capture off the live read path when the read addresses a document, with the exact
          // inputs this drift-checked answer consumed.
          if (docKey) {
            const { refs, retained } = frozen(flight.inputs);
            yield* history.keep(
              docKey,
              { read: request.read, argsKey: normalizedCanonical, answer, inputs: refs },
              retained,
            );
          }
          return answer;
        }
      }

      return yield* new Refused({
        problem: "read.refresh-needed",
        status: 409,
        message: `Inputs (${lastDeps.join(", ") || request.read}) changed while reading '${request.read}'.`,
      });
    });

    const nested: ReadDoor["Service"]["nested"] = <I, O>(source: ReadSource<I, O>, input: I) =>
      Effect.gen(function* () {
        const definition = registry.get(source.key);
        if (!definition || (!("data" in source) && source !== definition))
          return yield* new Refused({
            problem: "read.input",
            status: 400,
            message: `Host read is not registered: ${source.key}`,
          });
        const normalized = definition.input?.safeParse(input);
        if (normalized && !normalized.success)
          return yield* new Refused({
            problem: "read.input",
            status: 400,
            message: normalized.error.message,
          });
        const args = normalized ? normalized.data : input;
        const seq = yield* factClock.last;
        const flight = yield* runSharedFlight(definition, args, canonicalArgsOf(args), seq);
        const deps = yield* FeedDeps;
        for (const dep of flight.deps) yield* deps.record(dep);
        for (const consumed of flight.inputs) yield* deps.consume(consumed);
        // A definition reference above is the exact registered object; a contract reference decodes its result.
        if (!("data" in source)) return flight.value as O;
        const output = source.data.safeParse(flight.value);
        if (!output.success)
          return yield* new Refused({
            problem: "read.output",
            status: 500,
            message: `Read '${source.key}' output failed schema validation.`,
          });
        return output.data;
      });

    return ReadDoor.of({ value, nested });
  }),
);
