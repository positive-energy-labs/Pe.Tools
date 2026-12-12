import { BridgeWireCodes, BridgeWireRoutes } from "@pe/host-contracts/pe-revit-contract";
import {
  Context,
  Deferred,
  Effect,
  Exit,
  FiberMap,
  Layer,
  Option,
  PubSub,
  Queue,
  Stream,
  type Duration,
} from "effect";
import {
  BlobStore,
  RevitTransport,
  type BlobRef,
  type RevitRoster,
  type RevitSessionRef,
  type Sha256,
} from "../ports.ts";
import {
  RevitFleet,
  type Attempt,
  type Dispatched,
  type FleetDocument,
  type FleetEvent,
  type FleetRoster,
} from "../services.ts";
import {
  classifyWireReply,
  decodeDocumentActTarget,
  decodeOpFrame,
  decodeSseFrame,
  SDK_OP_BODY_LIMIT,
  sdkEventsPath,
  sdkOpCancelPath,
  sdkOpPath,
  utf8ByteLength,
} from "./wire.ts";

export interface RevitFleetLimitsConfig {
  readonly maxQueuePerSession: number;
  readonly maxSettledCache: number;
  readonly reconnectDelay: Duration.Input;
  readonly eventBuffer: number;
}

/** Bounds for `RevitFleet` queues, caches, and SSE reconnect backoff. */
export const RevitFleetLimits = Context.Reference<RevitFleetLimitsConfig>("pe/RevitFleetLimits", {
  defaultValue: () => ({
    maxQueuePerSession: 64,
    maxSettledCache: 512,
    reconnectDelay: "500 millis",
    eventBuffer: 256,
  }),
});

interface ActiveAttempt {
  readonly requestId: string;
  readonly intentSha: Sha256;
  readonly sessionId: string;
  state: "queued" | "dispatched" | "cancelled-before-dispatch" | "settled";
  readonly done: Deferred.Deferred<Dispatched>;
  readonly wireFinished: Deferred.Deferred<void>;
  settledOutcome: Dispatched["outcome"] | null;
}

interface SettledAttempt {
  readonly intentSha: Sha256 | null;
  readonly sessionId: string | null;
  readonly dispatched: Dispatched;
}

interface SlotJob {
  readonly attempt: Attempt;
  readonly wireBody: string;
  readonly active: ActiveAttempt;
}

interface SessionEntry {
  ref: RevitSessionRef;
  readonly documents: Map<string, FleetDocument>;
  cursor: { readonly incarnationId: string; readonly seq: number } | null;
  streamLost: boolean;
  closed: boolean;
  readonly waiting: SlotJob[];
  readonly notify: Queue.Queue<void>;
}

const cancelledDispatched: Dispatched = {
  outcome: { kind: "cancelled" },
  ranOn: null,
  evidence: null,
};

const refusedDispatched = (message: string): Dispatched => ({
  outcome: { kind: "refused", message },
  ranOn: null,
  evidence: null,
});

const unknownDispatched = (dispatched: boolean, message: string): Dispatched => ({
  outcome: { kind: "unknown", dispatched, message },
  ranOn: null,
  evidence: null,
});

/**
 * Portable Effect `RevitFleet` Layer over `RevitTransport` and `BlobStore`.
 *
 * - Zero module-level mutable state: every Layer build owns its own roster, queues, and fibers.
 * - Per-session bounded FIFO queue + single worker fiber enforces strict serial execution per Revit
 *   while independent Revit sessions run concurrently.
 * - `cancel(requestId)` bypasses the serial queue and immediately sends `POST /op/:id/cancel`
 *   without waiting on `POST /op/run`.
 * - Terminal wire outcomes persist raw wire bytes into `BlobStore` (`durable: true`) before returning.
 */
export const revitFleetLayer: Layer.Layer<RevitFleet, never, RevitTransport | BlobStore> =
  Layer.effect(
    RevitFleet,
    Effect.gen(function* () {
      const transport = yield* RevitTransport;
      const blobs = yield* BlobStore;
      const limits = yield* RevitFleetLimits;

      const sessions = new Map<string, SessionEntry>();
      const sessionWaiters = new Map<string, Array<Deferred.Deferred<void>>>();
      const activeAttempts = new Map<string, ActiveAttempt>();
      const settledAttempts = new Map<string, SettledAttempt>();
      let transportComplete = true;

      const wakeSessionWaiters = (predicate: (sessionId: string) => boolean) =>
        Effect.gen(function* () {
          for (const [sid, latches] of [...sessionWaiters.entries()]) {
            if (!predicate(sid)) continue;
            sessionWaiters.delete(sid);
            for (const latch of latches) {
              yield* Deferred.succeed(latch, undefined);
            }
          }
        });

      const eventsPubSub = yield* Effect.acquireRelease(
        PubSub.sliding<FleetEvent>(limits.eventBuffer),
        PubSub.shutdown,
      );
      const watchers = yield* FiberMap.make<string>();
      const workers = yield* FiberMap.make<string>();
      const rosterReady = yield* Deferred.make<void>();

      const buildRoster = (): FleetRoster => {
        const sortedSessions = [...sessions.values()].sort((a, b) =>
          a.ref.sessionId.localeCompare(b.ref.sessionId),
        );
        const documents: FleetDocument[] = [];
        let anyStreamLost = false;
        for (const entry of sortedSessions) {
          if (entry.streamLost) anyStreamLost = true;
          const sortedDocs = [...entry.documents.values()].sort((a, b) =>
            a.act.fence.openId.localeCompare(b.act.fence.openId),
          );
          documents.push(...sortedDocs);
        }
        return {
          sessions: sortedSessions.map((entry) => entry.ref),
          documents,
          complete: transportComplete && !anyStreamLost,
        };
      };

      const publishEvent = (event: FleetEvent) =>
        PubSub.publish(eventsPubSub, event).pipe(Effect.asVoid);

      const rememberSettled = (
        requestId: string,
        intentSha: Sha256 | null,
        sessionId: string | null,
        dispatched: Dispatched,
      ) => {
        settledAttempts.delete(requestId);
        settledAttempts.set(requestId, { intentSha, sessionId, dispatched });
        while (settledAttempts.size > limits.maxSettledCache) {
          const oldest = settledAttempts.keys().next().value;
          if (oldest === undefined) break;
          settledAttempts.delete(oldest);
        }
      };

      const decodeAndPersistWire = Effect.fn("RevitFleet.decodeAndPersistWire")(function* (
        rawBytes: Uint8Array,
        httpStatus: number,
        expected: {
          readonly requestId: string;
          readonly key?: string;
          readonly fallbackTarget: Attempt["target"];
          readonly isRecoveryRead: boolean;
        },
      ): Effect.fn.Return<Dispatched> {
        const frame = decodeOpFrame(rawBytes);
        if (!frame) {
          return unknownDispatched(
            true,
            `Revit returned malformed op wire frame (HTTP ${httpStatus}).`,
          );
        }
        const classified = classifyWireReply(frame, httpStatus, expected);
        let evidence: BlobRef | null = null;
        if (classified.storeEvidence && rawBytes.byteLength > 0) {
          const stored = yield* Effect.result(blobs.put(rawBytes, true));
          if (stored._tag === "Success") {
            evidence = stored.success;
          } else if (classified.requiresEvidence) {
            return unknownDispatched(
              true,
              "Failed to persist verified native wire evidence in BlobStore.",
            );
          }
        } else if (classified.requiresEvidence) {
          return unknownDispatched(
            true,
            "Cannot certify a terminal native outcome from empty wire bytes.",
          );
        }
        return {
          outcome: classified.outcome,
          ranOn: classified.ranOn,
          evidence,
        };
      });

      const executeJobOnWire = Effect.fn("RevitFleet.executeJobOnWire")(function* (
        job: SlotJob,
      ): Effect.fn.Return<Dispatched> {
        const { attempt, wireBody } = job;
        const exchangeResult = yield* Effect.result(
          transport.exchange(attempt.sessionId, {
            method: "POST",
            path: BridgeWireRoutes.OpRun,
            body: wireBody,
          }),
        );
        if (exchangeResult._tag === "Failure") {
          const lost = exchangeResult.failure;
          if (lost.sent === "not-sent") {
            return refusedDispatched("Revit session was unreachable before dispatch.");
          }
          return unknownDispatched(
            true,
            "Transport lost after sending attempt to Revit; inspect opState to recover.",
          );
        }
        const { status, body } = exchangeResult.success;
        return yield* decodeAndPersistWire(body, status, {
          requestId: attempt.requestId,
          key: attempt.key,
          fallbackTarget: attempt.target,
          isRecoveryRead: false,
        });
      });

      const drainSessionQueue = Effect.fn("RevitFleet.drainSessionQueue")(function* (
        entry: SessionEntry,
        reason: string,
      ) {
        entry.closed = true;
        yield* Queue.interrupt(entry.notify);
        const waiting = entry.waiting.splice(0, entry.waiting.length);
        for (const job of waiting) {
          if (job.active.state !== "queued") continue;
          job.active.state = "settled";
          activeAttempts.delete(job.active.requestId);
          yield* Deferred.succeed(job.active.wireFinished, undefined);
          yield* Deferred.succeed(job.active.done, refusedDispatched(reason));
        }
      });

      const nextQueuedJob = (entry: SessionEntry): Effect.Effect<SlotJob | null> =>
        Effect.gen(function* () {
          while (true) {
            const job = entry.waiting.shift();
            if (job) {
              if (job.active.state === "queued") return job;
              continue;
            }
            if (entry.closed) return null;
            const woken = yield* Effect.exit(Queue.take(entry.notify));
            if (Exit.isFailure(woken)) return null;
          }
        });

      const serveSession = (entry: SessionEntry): Effect.Effect<void> =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            while (true) {
              const job = yield* restore(nextQueuedJob(entry));
              if (!job) return;
              job.active.state = "dispatched";
              const exit = yield* Effect.exit(restore(executeJobOnWire(job)));
              const settled: Dispatched = Exit.isSuccess(exit)
                ? exit.value
                : unknownDispatched(
                    true,
                    "Revit fleet worker stopped while awaiting native attempt.",
                  );
              job.active.state = "settled";
              job.active.settledOutcome = settled.outcome;
              activeAttempts.delete(job.active.requestId);
              rememberSettled(
                job.attempt.requestId,
                job.attempt.intentSha,
                job.attempt.sessionId,
                settled,
              );
              yield* Deferred.succeed(job.active.wireFinished, undefined);
              yield* Deferred.succeed(job.active.done, settled);
              if (Exit.isFailure(exit)) return;
            }
          }),
        ).pipe(
          Effect.ensuring(
            drainSessionQueue(entry, "Revit session ended before this request was dispatched."),
          ),
        );

      const watchSession = (entry: SessionEntry): Effect.Effect<void> =>
        Effect.forever(
          Effect.suspend(() => {
            const sessionId = entry.ref.sessionId;
            let cursorMismatch = false;
            return transport.events(sessionId, sdkEventsPath(entry.cursor)).pipe(
              Stream.runForEach(
                Effect.fn("RevitFleet.handleSseFrame")(function* (jsonText: string) {
                  const frame = decodeSseFrame(jsonText);
                  if (!frame || frame.seq < 0) {
                    cursorMismatch = true;
                    return yield* Effect.fail("malformed-sse-frame" as const);
                  }
                  const invalidFence = frame.documents.some(
                    (row) =>
                      row.fence.incarnationId !== frame.incarnationId ||
                      row.fence.openId !== row.openId,
                  );
                  if (invalidFence) {
                    cursorMismatch = true;
                    return yield* Effect.fail("invalid-fence" as const);
                  }
                  const isSnapshot =
                    frame.event === "snapshot" ||
                    entry.cursor === null ||
                    entry.cursor.incarnationId !== frame.incarnationId;
                  if (!isSnapshot && entry.cursor && frame.seq !== entry.cursor.seq + 1) {
                    cursorMismatch = true;
                    return yield* Effect.fail("cursor-gap" as const);
                  }

                  const previousDocs = new Map(entry.documents);
                  if (isSnapshot) {
                    entry.documents.clear();
                  } else {
                    for (const removedId of frame.removedOpenIds ?? []) {
                      entry.documents.delete(removedId);
                    }
                  }

                  const changedDocs: FleetDocument[] = [];
                  for (const row of frame.documents) {
                    const act = decodeDocumentActTarget(row.key, row.fence);
                    if (!act) continue;
                    const doc: FleetDocument = {
                      sessionId,
                      act,
                      title: row.title,
                      isActive: row.isActive,
                      changeRevision: row.changeRevision,
                    };
                    const prev = previousDocs.get(row.openId);
                    entry.documents.set(row.openId, doc);
                    if (
                      frame.event === "DocumentChanged" ||
                      (prev !== undefined && doc.changeRevision > prev.changeRevision)
                    ) {
                      changedDocs.push(doc);
                    }
                  }

                  entry.cursor = { incarnationId: frame.incarnationId, seq: frame.seq };
                  entry.streamLost = false;

                  yield* publishEvent({ type: "roster", roster: buildRoster() });
                  for (const doc of changedDocs) {
                    yield* publishEvent({ type: "document-changed", document: doc });
                  }
                }),
              ),
              Effect.matchEffect({
                onSuccess: () => Effect.void,
                onFailure: () =>
                  Effect.gen(function* () {
                    if (cursorMismatch) {
                      entry.cursor = null;
                    }
                    // Preserve session and documents on transport loss; mark roster incomplete.
                    if (!entry.streamLost) {
                      entry.streamLost = true;
                      yield* publishEvent({ type: "roster", roster: buildRoster() });
                    }
                  }),
              }),
              Effect.andThen(Effect.sleep(limits.reconnectDelay)),
            );
          }),
        );

      const startSession = Effect.fn("RevitFleet.startSession")(function* (ref: RevitSessionRef) {
        const notify = yield* Queue.sliding<void>(1);
        const entry: SessionEntry = {
          ref,
          documents: new Map(),
          cursor: null,
          streamLost: false,
          closed: false,
          waiting: [],
          notify,
        };
        sessions.set(ref.sessionId, entry);
        yield* FiberMap.run(workers, ref.sessionId, serveSession(entry));
        yield* FiberMap.run(watchers, ref.sessionId, watchSession(entry));
      });

      const stopSession = Effect.fn("RevitFleet.stopSession")(function* (sessionId: string) {
        const entry = sessions.get(sessionId);
        if (!entry) return;
        sessions.delete(sessionId);
        yield* FiberMap.remove(watchers, sessionId);
        yield* FiberMap.remove(workers, sessionId);
        yield* drainSessionQueue(entry, "Revit session ended before this request was dispatched.");
        yield* publishEvent({ type: "session-ended", sessionId });
      });

      const applyRoster = Effect.fn("RevitFleet.applyRoster")(function* (next: RevitRoster) {
        transportComplete = next.complete;
        const found = new Map(next.sessions.map((ref) => [ref.sessionId, ref]));

        for (const [sessionId, entry] of [...sessions.entries()]) {
          const updated = found.get(sessionId);
          if (!updated) {
            // When `complete: false`, absence is NOT evidence of death: preserve session truth.
            if (!next.complete) continue;
            yield* stopSession(sessionId);
            continue;
          }
          if (
            updated.process.instanceId !== entry.ref.process.instanceId ||
            updated.process.id !== entry.ref.process.id ||
            updated.process.startUtcUnixMs !== entry.ref.process.startUtcUnixMs
          ) {
            yield* stopSession(sessionId);
            yield* startSession(updated);
          } else {
            entry.ref = updated;
          }
        }

        for (const [sessionId, ref] of found) {
          if (!sessions.has(sessionId)) {
            yield* startSession(ref);
          }
        }

        yield* Deferred.succeed(rosterReady, undefined);
        yield* wakeSessionWaiters((sid) => sessions.has(sid));
        if (sessionWaiters.size > 0) {
          const head = yield* Stream.runHead(transport.roster);
          const present = new Set(
            Option.isSome(head) ? head.value.sessions.map((s) => s.sessionId) : [],
          );
          yield* wakeSessionWaiters((sid) => !present.has(sid));
        }
        yield* publishEvent({ type: "roster", roster: buildRoster() });
      });

      yield* transport.roster.pipe(Stream.runForEach(applyRoster), Effect.forkScoped);

      // Ensure the initial roster subscription and snapshot have settled before callers interact.
      yield* Deferred.await(rosterReady);

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          yield* wakeSessionWaiters(() => true);
          for (const entry of sessions.values()) {
            yield* drainSessionQueue(
              entry,
              "Revit fleet shut down before this request was dispatched.",
            );
          }
          sessions.clear();
          activeAttempts.clear();
          settledAttempts.clear();
        }),
      );

      const roster = Effect.sync(buildRoster);

      const events: Stream.Stream<FleetEvent> = Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(eventsPubSub);
          const initial: FleetEvent = { type: "roster", roster: buildRoster() };
          return Stream.concat(Stream.make(initial), Stream.fromSubscription(subscription));
        }),
      );

      const dispatch = Effect.fn("RevitFleet.dispatch")(function* (
        attempt: Attempt,
      ): Effect.fn.Return<Dispatched> {
        let wireBody: string;
        try {
          wireBody = JSON.stringify({
            requestId: attempt.requestId,
            key: attempt.key,
            body: attempt.body ?? {},
            ...(attempt.target ? { target: attempt.target } : {}),
          });
        } catch {
          return refusedDispatched("Attempt payload could not be serialized as JSON.");
        }
        if (utf8ByteLength(wireBody) > SDK_OP_BODY_LIMIT) {
          return refusedDispatched("Native dispatch exceeds the 16 MiB body limit.");
        }

        const existingActive = activeAttempts.get(attempt.requestId);
        if (existingActive) {
          if (
            existingActive.intentSha !== attempt.intentSha ||
            existingActive.sessionId !== attempt.sessionId
          ) {
            return refusedDispatched("Duplicate requestId with conflicting intent or session.");
          }
          return yield* Deferred.await(existingActive.done);
        }

        const existingSettled = settledAttempts.get(attempt.requestId);
        if (existingSettled) {
          if (
            (existingSettled.intentSha !== null &&
              existingSettled.intentSha !== attempt.intentSha) ||
            (existingSettled.sessionId !== null && existingSettled.sessionId !== attempt.sessionId)
          ) {
            return refusedDispatched("Duplicate requestId with conflicting intent or session.");
          }
          return existingSettled.dispatched;
        }

        let entry = sessions.get(attempt.sessionId);
        if (!entry) {
          const head = yield* Stream.runHead(transport.roster);
          if (
            Option.isSome(head) &&
            head.value.sessions.some((s) => s.sessionId === attempt.sessionId)
          ) {
            entry = sessions.get(attempt.sessionId);
            if (!entry) {
              const latch = yield* Deferred.make<void>();
              const list = sessionWaiters.get(attempt.sessionId) ?? [];
              list.push(latch);
              sessionWaiters.set(attempt.sessionId, list);
              yield* Deferred.await(latch);
              entry = sessions.get(attempt.sessionId);
            }
          }
        }
        if (!entry || entry.closed) {
          return refusedDispatched(`Revit session '${attempt.sessionId}' is not connected.`);
        }

        if (entry.waiting.length >= limits.maxQueuePerSession) {
          return refusedDispatched(
            `Revit session queue is full (${limits.maxQueuePerSession} waiting).`,
          );
        }

        const done = yield* Deferred.make<Dispatched>();
        const wireFinished = yield* Deferred.make<void>();
        const active: ActiveAttempt = {
          requestId: attempt.requestId,
          intentSha: attempt.intentSha,
          sessionId: attempt.sessionId,
          state: "queued",
          done,
          wireFinished,
          settledOutcome: null,
        };
        activeAttempts.set(attempt.requestId, active);
        entry.waiting.push({ attempt, wireBody, active });
        Queue.offerUnsafe(entry.notify, undefined);

        return yield* Deferred.await(done);
      });

      const opState = Effect.fn("RevitFleet.opState")(function* (
        sessionId: string,
        requestId: string,
      ): Effect.fn.Return<Dispatched> {
        const exchangeResult = yield* Effect.result(
          transport.exchange(sessionId, {
            method: "GET",
            path: sdkOpPath(requestId),
          }),
        );
        if (exchangeResult._tag === "Failure") {
          const lost = exchangeResult.failure;
          return unknownDispatched(
            lost.sent !== "not-sent",
            "Transport lost while querying Revit opState.",
          );
        }
        const { status, body } = exchangeResult.success;
        return yield* decodeAndPersistWire(body, status, {
          requestId,
          fallbackTarget: null,
          isRecoveryRead: true,
        });
      });

      const cancel = Effect.fn("RevitFleet.cancel")(function* (requestId: string) {
        const active = activeAttempts.get(requestId);
        if (!active) {
          // Cancel arrived before dispatch (or for an un-dispatched id): record a settled
          // cancelled outcome if none exists so a racing later dispatch cannot execute.
          if (!settledAttempts.has(requestId)) {
            rememberSettled(requestId, null, null, cancelledDispatched);
          }
          return;
        }

        if (active.state === "queued") {
          active.state = "cancelled-before-dispatch";
          activeAttempts.delete(requestId);
          const entry = sessions.get(active.sessionId);
          if (entry) {
            const idx = entry.waiting.findIndex((job) => job.active === active);
            if (idx !== -1) entry.waiting.splice(idx, 1);
          }
          rememberSettled(requestId, active.intentSha, active.sessionId, cancelledDispatched);
          yield* Deferred.succeed(active.wireFinished, undefined);
          yield* Deferred.succeed(active.done, cancelledDispatched);
          return;
        }

        if (active.state !== "dispatched") return;

        // Stop Bug 1B + P-029 fix: bypass the per-session serial slot and immediately
        // POST /op/:id/cancel without waiting on POST /op/run. If Revit answers unknown-request
        // because cancel raced ahead of POST /op/run arriving, await exchange completion (bounded)
        // and retry once so cancellation is never silently lost.
        const postCancel = () =>
          Effect.result(
            transport.exchange(active.sessionId, {
              method: "POST",
              path: sdkOpCancelPath(requestId),
            }),
          );
        const first = yield* postCancel();
        if (first._tag === "Failure") {
          yield* Effect.logWarning(
            `RevitFleet.cancel transport lost for requestId=${requestId} session=${active.sessionId} sent=${first.failure.sent}`,
          );
          return;
        }
        const firstFrame = decodeOpFrame(first.success.body);
        if (
          firstFrame?.verdict === "refused" &&
          firstFrame.code === BridgeWireCodes.UnknownRequest &&
          (active.state === "dispatched" || active.settledOutcome?.kind === "unknown")
        ) {
          yield* Deferred.await(active.wireFinished).pipe(Effect.timeoutOption("1 second"));
          if (active.state === "dispatched" || active.settledOutcome?.kind === "unknown") {
            const retry = yield* postCancel();
            if (retry._tag === "Failure") {
              yield* Effect.logWarning(
                `RevitFleet.cancel retry transport lost for requestId=${requestId} session=${active.sessionId} sent=${retry.failure.sent}`,
              );
            }
          }
        }
      });

      return RevitFleet.of({
        roster,
        events,
        dispatch,
        opState,
        cancel,
      });
    }),
  );
