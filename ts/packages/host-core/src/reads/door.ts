import {
  canonicalRouteInput,
  documentKeySchema,
  type DocumentActTarget,
  type DocumentKey,
  type FeedDep,
  type StatelessRead,
} from "@pe/host-contracts/agent";
import { z } from "zod";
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
  type FleetDocument,
  type Flight,
  type ReadSource,
} from "../services.ts";
import { Readings } from "../readings/index.ts";
import { DesignSelectionResolver } from "../selection/resolver.ts";
import { sha256Hex } from "../sha256.ts";
import { FactClock } from "./fact-clock.ts";
import { collectFeedDeps, FeedDepsNoopLayer } from "./feed-deps.ts";
import { ReadRegistry, executeRead, type RegisteredRead } from "./registry.ts";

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

const liveDocumentOf = (
  docs: readonly FleetDocument[],
  docKey: DocumentKey | null,
  args: unknown,
): DocumentActTarget | undefined => {
  if (!docKey) return undefined;
  const rawTarget =
    typeof args === "object" && args !== null && "target" in args
      ? (args as { target?: unknown }).target
      : undefined;
  const session =
    typeof rawTarget === "object" &&
    rawTarget !== null &&
    "session" in rawTarget &&
    typeof rawTarget.session === "string"
      ? rawTarget.session
      : undefined;
  const matches = docs.filter(
    (doc) => doc.act.key === docKey && (session === undefined || doc.sessionId === session),
  );
  return matches.length === 1 ? matches[0]!.act : undefined;
};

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
  | Readings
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
    const readings = yield* Readings;
    const registry = yield* ReadRegistry;
    const maxRetries = yield* ReadDoorMaxRetries;

    const flights = new Map<string, SharedFlight<unknown>>();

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
              Effect.provideService(Readings, readings),
              Effect.provideService(RevitRead, revitRead),
              Effect.provideService(WorkRead, workRead),
              Effect.provideService(HomeRead, homeRead),
              Effect.provideService(HeavyReadCache, heavyCache),
              Effect.provideService(RequestIdentity, identity),
              Effect.onExit((exit) =>
                Effect.sync(() => {
                  created.settled = true;
                  if (flights.get(flightKey) === (created as SharedFlight<unknown>)) {
                    flights.delete(flightKey);
                  }
                }).pipe(Effect.andThen(Deferred.done(created.deferred, exit)), Effect.asVoid),
              ),
            );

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
        } else if (!request.selection) {
          return yield* new Refused({
            next: { kind: "again" },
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
          next: { kind: "again" },
          problem: "selection.document-mismatch",
          status: 409,
          message: `'${request.read}' reads another document than its selection.`,
        });
      if (selection) {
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
          next: { kind: "again" },
          problem: "read.input",
          status: 400,
          message: `Host read is not registered: ${request.read}`,
        });
      }

      const changed = new Set<FeedDep>();
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const seq = yield* factClock.last;
        const feedSeq = yield* factClock.externalSeq;
        const attemptResult = yield* Effect.result(
          runSharedFlight(definition, normalizedArgs, normalizedCanonical, seq),
        );
        if (attemptResult._tag === "Failure") {
          if (attemptResult.failure.problem === "read.refresh-needed" && attempt < maxRetries)
            continue;
          return yield* attemptResult.failure;
        }
        const flight = attemptResult.success;
        const liveDocument = docKey
          ? yield* revitRead.documents.pipe(
              Effect.provide(FeedDepsNoopLayer),
              Effect.map((docs) => liveDocumentOf(docs, docKey, normalizedArgs)),
              Effect.catch(() => Effect.succeed(undefined)),
            )
          : undefined;
        const moved = yield* factClock.moved(seq, flight.deps);
        if (moved.length === 0) {
          const evaluation = sha256Hex(
            canonicalRouteInput([request.read, normalizedCanonical, flight.deps, flight.value]),
          );
          const answer: StatelessRead = {
            value: flight.value,
            seq: feedSeq,
            deps: [...flight.deps],
            ranOn: {
              kind: "live",
              capturing: false,
              ...(liveDocument ? { document: liveDocument } : {}),
            },
            evaluation,
          };
          if (docKey) {
            const inputs = { work: flight.inputs.map((input) => input.ref) };
            yield* history.keep(
              docKey,
              { read: request.read, argsKey: normalizedCanonical, answer, inputs },
              flight.inputs.map((input) => input.bytes),
            );
          }
          return answer;
        }
        for (const dep of moved) changed.add(dep);
      }

      return yield* new Refused({
        next: { kind: "again" },
        problem: "read.refresh-needed",
        status: 409,
        message: `${[...changed].join(", ")} changed while reading '${request.read}' (tried ${maxRetries + 1} times).`,
      });
    });

    const nested: ReadDoor["Service"]["nested"] = <I, O>(source: ReadSource<I, O>, input: I) =>
      Effect.gen(function* () {
        const definition = registry.get(source.key);
        if (!definition || (!("data" in source) && source !== definition))
          return yield* new Refused({
            next: { kind: "again" },
            problem: "read.input",
            status: 400,
            message: `Host read is not registered: ${source.key}`,
          });
        const normalized = definition.input?.safeParse(input);
        if (normalized && !normalized.success)
          return yield* new Refused({
            next: { kind: "again" },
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
        if (!("data" in source)) return flight.value as O;
        const output = source.data.safeParse(flight.value);
        if (!output.success)
          return yield* new Refused({
            next: { kind: "internal" },
            problem: "read.output",
            status: 500,
            message: `Read '${source.key}' output failed schema validation: ${z.prettifyError(output.error).slice(0, 500)}`,
          });
        return output.data;
      });

    return ReadDoor.of({ value, nested });
  }),
);
