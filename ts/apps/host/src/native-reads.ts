import { sameOpenFence, type DocumentActTarget } from "@pe/host-contracts/agent";
import { RevitFleet, sha256Hex } from "@pe/host-core";
import type { ReadingDemand } from "@pe/host-internal/native-read";
import { InvalidRead, ReadBusy, ReadRetiring } from "@pe/host-internal/read-errors";

const READ_VALUE_BYTES = 32 * 1024 * 1024;
import type {
  CausalTerminalState,
  DoorFailure,
  NativeAnswer,
  NativeOutcome,
  NativeTerminalEvidence,
  PreparedRead,
  RequestIdentityData,
} from "@pe/host-internal/request-contracts";
import { Context, Deferred, Effect, Exit, Layer, Schema } from "effect";
import { randomUUID } from "node:crypto";
import {
  canonicalJson,
  decodePreparedRead,
} from "../../../packages/host-internal/src/read-admission.ts";

/** Per-fiber callback recording the exact confirmed document opening a native read ran against. */
export const NativeReadRecorder = Context.Reference<((act: DocumentActTarget) => void) | null>(
  "pe/NativeReadRecorder",
  { defaultValue: () => null },
);

const NativeReadLimits = Context.Reference<{
  entries: number;
  joiners: number;
  keyBytes: number;
  resultBytes: number;
}>("NativeReadLimits", {
  defaultValue: () => ({
    entries: 64,
    joiners: 256,
    keyBytes: 1024 * 1024,
    resultBytes: READ_VALUE_BYTES,
  }),
});

type Flight = {
  readonly requestId: string;
  readonly ready: Deferred.Deferred<boolean>;
  readonly settled: Deferred.Deferred<void>;
  readonly answer: Deferred.Deferred<NativeAnswer<unknown>, DoorFailure>;
  readonly demands: Set<ReadingDemand>;
  callers: number;
  retiring: boolean;
  terminal: boolean;
  outcome?: NativeOutcome;
  /** The exact act of the open the reply confirmed; each joined caller remembers it as read. */
  ranOn: DocumentActTarget | null;
};

export class NativeReads extends Context.Service<
  NativeReads,
  {
    readonly join: <A>(
      read: PreparedRead<A>,
      session: string,
      /** The open document's key, or null for a non-document target; part of the flight identity. */
      documentKey: string | null,
      owner?: RequestIdentityData,
      waitForRetirement?: boolean,
      demand?: ReadingDemand,
      label?: string,
      namedSession?: string,
    ) => Effect.Effect<NativeAnswer<A>, DoorFailure>;
    readonly state: (owner: RequestIdentityData) => CausalTerminalState;
    readonly settle: (owner: RequestIdentityData) => Effect.Effect<CausalTerminalState>;
  }
>()("NativeReads") {
  static readonly layer: Layer.Layer<NativeReads, never, RevitFleet> = Layer.effect(
    NativeReads,
    Effect.gen(function* () {
      const fleet = yield* RevitFleet;
      const scope = yield* Effect.scope;
      const limits = yield* NativeReadLimits;
      if (Object.values(limits).some((value) => !Number.isSafeInteger(value) || value < 1))
        return yield* Effect.die(new Error("Native read bounds must be positive safe integers"));
      const flights = new Map<string, Flight>();
      const owned = new WeakMap<RequestIdentityData, Set<Flight>>();
      const state = (owner: RequestIdentityData): CausalTerminalState => {
        const evidence = [...(owned.get(owner) ?? [])].map((flight): NativeTerminalEvidence => {
          const outcome = flight.outcome ?? "unknown-until-reconciled";
          return !flight.terminal ||
            outcome === "unknown-until-reconciled" ||
            outcome === "native-cancel-requested"
            ? { nativeRequestId: flight.requestId, outcome, settlement: "unknown-until-reconciled" }
            : { nativeRequestId: flight.requestId, outcome, settlement: "terminal" };
        });
        if (evidence.every((entry) => entry.settlement === "terminal"))
          return { kind: "settled", requiredDescendants: [], evidence };
        return { kind: "unsettled", requiredDescendants: [], evidence };
      };
      yield* Effect.addFinalizer(() => Effect.sync(() => flights.clear()));
      const busy = (message: string) =>
        new ReadBusy({ message, status: 429, problem: "read.capacity" });

      const join = Effect.fn("NativeReads.join")(function* <A>(
        read: PreparedRead<A>,
        session: string,
        documentKey: string | null,
        owner?: RequestIdentityData,
        waitForRetirement = false,
        demand?: ReadingDemand,
        _label?: string,
        namedSession?: string,
      ): Effect.fn.Return<NativeAnswer<A>, DoorFailure> {
        const recorder = yield* NativeReadRecorder;
        const descriptor = read.descriptor;
        const lifetime = descriptor.openDocumentLifetime;
        const target: DocumentActTarget | null =
          "key" in lifetime ? { key: lifetime.key, fence: lifetime.fence } : null;
        const identity = canonicalJson(
          Schema.decodeUnknownSync(Schema.Json)([descriptor, documentKey, namedSession ?? null]),
        );
        if (Buffer.byteLength(identity) > limits.keyBytes)
          return yield* busy("Native read identity exceeds its byte bound");
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            let flight = flights.get(identity);
            while (flight?.retiring) {
              if (!waitForRetirement)
                return yield* new ReadRetiring({
                  message: "Revit is finishing an earlier read. Try again once it finishes.",
                  status: 409,
                  problem: "read.retiring",
                });
              const retiring = flight;
              if (retiring.callers >= limits.joiners)
                return yield* busy("Native read joiner capacity reached");
              retiring.callers++;
              yield* restore(Deferred.await(retiring.settled)).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    retiring.callers--;
                  }),
                ),
              );
              flight = flights.get(identity);
            }
            let start: Effect.Effect<void> | undefined;
            if (!flight) {
              if (flights.size >= limits.entries)
                return yield* busy("Native read capacity reached");
              const created: Flight = {
                requestId: randomUUID(),
                ready: yield* Deferred.make<boolean>(),
                settled: yield* Deferred.make<void>(),
                answer: yield* Deferred.make<NativeAnswer<unknown>, DoorFailure>(),
                demands: new Set(),
                callers: 0,
                retiring: false,
                terminal: false,
                ranOn: null,
              };
              flights.set(identity, created);
              flight = created;
              const intentSha = sha256Hex(identity);
              start = Effect.gen(function* () {
                const hasDemand = () => {
                  for (const joiner of created.demands) if (joiner.current()) return true;
                  created.retiring = true;
                  return false;
                };
                if (!hasDemand()) {
                  created.terminal = true;
                  created.outcome = "never-dispatched";
                  flights.delete(identity);
                  yield* Deferred.succeed(created.ready, false);
                  yield* Deferred.fail(
                    created.answer,
                    new InvalidRead({
                      message: "Native read demand ended before dispatch",
                      status: 499,
                      problem: "read.aborted",
                    }),
                  );
                  yield* Deferred.succeed(created.settled, undefined);
                  return;
                }

                const startedAt = Date.now();
                yield* Deferred.succeed(created.ready, true);
                yield* Effect.logInfo(
                  `Native read queued op=${descriptor.operationKey} request=${created.requestId}`,
                );

                const dispatched = yield* fleet.dispatch({
                  requestId: created.requestId,
                  intentSha,
                  sessionId: session,
                  key: descriptor.operationKey,
                  body: JSON.parse(descriptor.normalizedInput),
                  target,
                  via: null,
                });

                const outcomeExit: Exit.Exit<
                  NativeAnswer<unknown>,
                  DoorFailure
                > = yield* Effect.exit(
                  Effect.gen(function* () {
                    switch (dispatched.outcome.kind) {
                      case "succeeded": {
                        if (
                          "key" in lifetime &&
                          dispatched.ranOn &&
                          (dispatched.ranOn.key !== lifetime.key ||
                            !sameOpenFence(dispatched.ranOn.fence, lifetime.fence))
                        ) {
                          created.outcome = "committed";
                          return yield* new InvalidRead({
                            message: "Native read target changed after admission",
                            status: 409,
                            problem: "read.target",
                          });
                        }
                        const json = yield* Schema.decodeUnknownEffect(Schema.Json)(
                          dispatched.outcome.result,
                        ).pipe(
                          Effect.mapError(
                            () =>
                              new InvalidRead({
                                message: "Native answer is not JSON",
                                status: 502,
                                problem: "read.response",
                              }),
                          ),
                        );
                        const byteSize = Buffer.byteLength(JSON.stringify(json));
                        if (byteSize > limits.resultBytes)
                          return yield* busy("Native read result exceeds its byte bound");
                        created.ranOn = dispatched.ranOn;
                        created.outcome = "committed";
                        return {
                          value: json,
                          nativeRequestId: created.requestId,
                          actualTarget: {
                            processIncarnation: descriptor.processIncarnation,
                            openDocumentLifetime:
                              dispatched.ranOn ?? descriptor.openDocumentLifetime,
                          },
                          freshness: { freshnessGeneration: descriptor.freshnessGeneration },
                          cost: { bytes: byteSize, elapsed: Date.now() - startedAt },
                          outcome: "committed" as const,
                        };
                      }
                      case "failed":
                        created.outcome = "native-acknowledged";
                        return yield* new InvalidRead({
                          message: dispatched.outcome.message,
                          status: dispatched.outcome.status,
                          problem: "native.failed",
                        });
                      case "refused":
                        created.outcome = "never-dispatched";
                        return yield* new InvalidRead({
                          message: dispatched.outcome.message,
                          status: 409,
                          problem: "native.refused",
                        });
                      case "cancelled":
                        created.outcome = dispatched.outcome.notDispatched
                          ? "never-dispatched"
                          : "native-acknowledged";
                        return yield* new InvalidRead({
                          message: "Native read was cancelled",
                          status: 499,
                          problem: "native.cancelled",
                        });
                      case "unknown":
                        created.outcome = "unknown-until-reconciled";
                        return yield* new InvalidRead({
                          message: dispatched.outcome.message,
                          status: 503,
                          problem: "native.unknown",
                        });
                    }
                  }),
                );

                created.terminal = true;
                flights.delete(identity);
                yield* Deferred.done(created.answer, outcomeExit);
                yield* Deferred.succeed(created.settled, undefined);
                yield* Effect.logInfo(
                  `Native read terminal op=${descriptor.operationKey} request=${created.requestId} outcome=${created.outcome ?? "unknown-until-reconciled"}`,
                );
              });
            }
            const joined = flight;
            if (joined.callers >= limits.joiners)
              return yield* busy("Native read joiner capacity reached");
            if (owner) {
              const held = owned.get(owner) ?? new Set<Flight>();
              held.add(joined);
              owned.set(owner, held);
            }
            const active = { current: () => demand?.current() ?? true };
            joined.demands.add(active);
            joined.callers++;
            // The shared flight has no caller. Only a successful join records its confirmed open.
            if (start)
              yield* start.pipe(
                Effect.provideService(NativeReadRecorder, null),
                Effect.forkIn(scope),
              );
            return yield* restore(
              Effect.logInfo(
                `Native read joined op=${descriptor.operationKey} request=${joined.requestId} callers=${joined.callers}`,
              ).pipe(Effect.andThen(Deferred.await(joined.answer))),
            ).pipe(
              Effect.flatMap((answer) =>
                decodePreparedRead(read, answer.value).pipe(
                  Effect.mapError(
                    (error) =>
                      new InvalidRead({
                        message: `Native response violates its operation Schema: ${error.message}`,
                        status: 502,
                        problem: "read.response",
                      }),
                  ),
                  Effect.tapError((error) =>
                    Effect.logError(
                      `Native read decode failed op=${descriptor.operationKey} request=${joined.requestId}: ${error.message}`,
                    ),
                  ),
                  Effect.map((value) => ({ ...answer, value })),
                ),
              ),
              // Owner ruling 5: this caller read exactly the open the reply confirmed.
              Effect.tap(() =>
                Effect.sync(() => {
                  if (joined.ranOn && !joined.retiring) recorder?.(joined.ranOn);
                }),
              ),
              Effect.onExit((exit) =>
                Effect.gen(function* () {
                  joined.demands.delete(active);
                  joined.callers--;
                  if (joined.callers !== 0 || joined.terminal || joined.retiring) return;
                  // Unknown failures also leave no consumer; keep the identity fenced until terminal.
                  if (!Exit.isFailure(exit)) return;
                  joined.retiring = true;
                  yield* Deferred.await(joined.ready).pipe(
                    Effect.flatMap((acquired) =>
                      acquired && !joined.terminal
                        ? fleet.cancel(joined.requestId).pipe(
                            Effect.tap(() =>
                              Effect.logInfo(
                                `Native read cancel requested op=${descriptor.operationKey} request=${joined.requestId}`,
                              ),
                            ),
                            Effect.raceFirst(Deferred.await(joined.settled)),
                          )
                        : Effect.void,
                    ),
                    Effect.forkIn(scope),
                  );
                }),
              ),
            );
          }),
        );
      });
      return {
        join,
        state,
        settle: (owner) =>
          Effect.gen(function* () {
            for (const flight of owned.get(owner) ?? []) yield* Deferred.await(flight.settled);
            return state(owner);
          }),
      };
    }),
  );
}
