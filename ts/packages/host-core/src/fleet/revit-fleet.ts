import type { DocumentLineageEvent } from "@pe/host-contracts/agent";
import { BridgeWireFields, BridgeWireRoutes } from "@pe/host-contracts/pe-revit-contract";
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
  decodeDocumentAddress,
  decodeLineageEvents,
  decodeOpFrame,
  decodeSseFrame,
  isUnknownRequestFrame,
  SDK_OP_BODY_LIMIT,
  sdkEventsPath,
  sdkOpCancelPath,
  sdkOpPath,
  utf8ByteLength,
  type ClassifiedWireReply,
} from "./wire.ts";

const DEFAULT_POLL_DELAY: Duration.Input = "250 millis";
const DEFAULT_MAX_SETTLEMENT_POLLS = 240;
const DEFAULT_CANCEL_RETRY_TIMEOUT: Duration.Input = "1 second";

export interface RevitFleetLimitsConfig {
  readonly maxQueuePerSession: number;
  readonly maxSettledCache: number;
  readonly reconnectDelay: Duration.Input;
  readonly eventBuffer: number;
  readonly pollDelay?: Duration.Input;
  readonly maxSettlementPolls?: number;
  readonly cancelRetryTimeout?: Duration.Input;
}

/** Bounds for `RevitFleet` queues, caches, settlement polling, and SSE reconnect backoff. */
export const RevitFleetLimits = Context.Reference<RevitFleetLimitsConfig>("pe/RevitFleetLimits", {
  defaultValue: () => ({
    maxQueuePerSession: 64,
    maxSettledCache: 512,
    reconnectDelay: "500 millis",
    eventBuffer: 256,
    pollDelay: DEFAULT_POLL_DELAY,
    maxSettlementPolls: DEFAULT_MAX_SETTLEMENT_POLLS,
    cancelRetryTimeout: DEFAULT_CANCEL_RETRY_TIMEOUT,
  }),
});

type AttemptAvailability = "reached" | "not-sent" | "uncertain";

interface ActiveAttempt {
  readonly requestId: string;
  readonly intentSha: Sha256;
  readonly sessionId: string;
  state: "queued" | "dispatched" | "cancelled-before-dispatch" | "settled";
  cancelRequested: boolean;
  readonly done: Deferred.Deferred<Dispatched>;
  readonly availability: Deferred.Deferred<AttemptAvailability>;
  settledOutcome: Dispatched["outcome"] | null;
}

const sameIncarnation = (a: RevitSessionRef, b: RevitSessionRef): boolean =>
  a.process.instanceId === b.process.instanceId &&
  a.process.id === b.process.id &&
  a.process.startUtcUnixMs === b.process.startUtcUnixMs &&
  a.sdkSessionId === b.sdkSessionId;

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
  readonly projectHomes: Map<string, string | null>;
  lineage: DocumentLineageEvent[];
  cursor: { readonly incarnationId: string; readonly seq: number } | null;
  streamLost: boolean;
  closed: boolean;
  readonly waiting: SlotJob[];
  readonly notify: Queue.Queue<void>;
}

const projectHomeKey = (incarnationId: string, openId: string) => `${incarnationId}:${openId}`;

const projectHomeResultPath = (result: unknown): string | null | undefined => {
  if (typeof result !== "object" || result === null || !("path" in result)) return undefined;
  const path = (result as { path?: unknown }).path;
  return typeof path === "string" || path === null ? path : undefined;
};

const cancelledDispatched: Dispatched = {
  outcome: { kind: "cancelled", notDispatched: true },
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
        const lineage: DocumentLineageEvent[] = [];
        let anyStreamLost = false;
        for (const entry of sortedSessions) {
          if (entry.streamLost) anyStreamLost = true;
          const sortedDocs = [...entry.documents.values()].sort((a, b) =>
            a.act.fence.openId.localeCompare(b.act.fence.openId),
          );
          documents.push(...sortedDocs);
          lineage.push(...entry.lineage);
        }
        return {
          sessions: sortedSessions.map((entry) => entry.ref),
          documents,
          ...(lineage.length ? { lineage } : {}),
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

      const persistClassifiedWire = Effect.fn("RevitFleet.persistClassifiedWire")(function* (
        rawBytes: Uint8Array,
        classified: ClassifiedWireReply,
      ): Effect.fn.Return<Dispatched> {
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
        return yield* persistClassifiedWire(rawBytes, classified);
      });

      const isSameLiveIncarnation = Effect.fn("RevitFleet.isSameLiveIncarnation")(function* (
        entry: SessionEntry,
        initialRef: RevitSessionRef,
      ): Effect.fn.Return<boolean> {
        if (entry.closed || sessions.get(initialRef.sessionId) !== entry || !transportComplete) {
          return false;
        }
        const head = yield* Stream.runHead(transport.roster);
        if (Option.isNone(head) || !head.value.complete) return false;
        const liveRef = head.value.sessions.find((s) => s.sessionId === initialRef.sessionId);
        return liveRef !== undefined && sameIncarnation(initialRef, liveRef);
      });

      const executeJobOnWire = Effect.fn("RevitFleet.executeJobOnWire")(function* (
        entry: SessionEntry,
        job: SlotJob,
      ): Effect.fn.Return<Dispatched> {
        const { attempt, wireBody, active } = job;
        const initialRef = entry.ref;
        const pollDelay = limits.pollDelay ?? DEFAULT_POLL_DELAY;
        const maxPolls = limits.maxSettlementPolls ?? DEFAULT_MAX_SETTLEMENT_POLLS;

        let method: "POST" | "GET" = "POST";
        let admitted = false;
        let reposted = false;
        let polls = 0;

        while (true) {
          if (entry.closed || sessions.get(attempt.sessionId) !== entry) {
            return unknownDispatched(true, "Revit session ended before this attempt settled.");
          }

          const isPost = method === "POST";
          const exchangeResult = yield* Effect.result(
            transport.exchange(
              attempt.sessionId,
              isPost
                ? { method: "POST", path: BridgeWireRoutes.OpRun, body: wireBody }
                : { method: "GET", path: sdkOpPath(attempt.requestId) },
            ),
          );
          method = "GET";

          if (exchangeResult._tag === "Failure") {
            const lost = exchangeResult.failure;
            if (isPost && !admitted && lost.sent === "not-sent") {
              yield* Deferred.succeed(active.availability, "not-sent");
              return refusedDispatched("Revit session was unreachable before dispatch.");
            }
            if (isPost) {
              // Uncertain POST: hold the serial slot and immediately probe GET /op/:id (Rule 1 + Rule 2).
              if (polls >= maxPolls) {
                return unknownDispatched(
                  true,
                  "Transport lost after sending attempt to Revit; inspect opState to recover.",
                );
              }
              polls += 1;
              continue;
            }
            // Recovery GET failed: if the complete roster proves the session is gone, settle immediately.
            const head = yield* Stream.runHead(transport.roster);
            if (
              Option.isSome(head) &&
              head.value.complete &&
              !head.value.sessions.some((s) => s.sessionId === attempt.sessionId)
            ) {
              return unknownDispatched(
                true,
                "Revit session disappeared while recovering attempt outcome.",
              );
            }
            if (polls >= maxPolls) {
              return unknownDispatched(
                true,
                "Transport lost while settling attempt outcome; inspect opState to recover.",
              );
            }
            polls += 1;
            yield* Effect.sleep(pollDelay);
            continue;
          }

          const { status, body } = exchangeResult.success;
          const frame = decodeOpFrame(body);
          if (!frame) {
            yield* Deferred.succeed(active.availability, "uncertain");
            return unknownDispatched(
              true,
              `Revit returned malformed op wire frame (HTTP ${status}).`,
            );
          }

          // Rule 2: Recovery GET /op/:id returned op.unknown-request. Re-post ONCE only when
          // the bridge session incarnation is provably unchanged and the attempt was never admitted.
          if (!isPost && isUnknownRequestFrame(frame, attempt.requestId)) {
            if (!admitted && !reposted) {
              const sameLive = yield* isSameLiveIncarnation(entry, initialRef);
              if (sameLive) {
                if (active.cancelRequested) {
                  yield* Deferred.succeed(active.availability, "not-sent");
                  return cancelledDispatched;
                }
                reposted = true;
                method = "POST";
                continue;
              }
            }
            yield* Deferred.succeed(active.availability, "uncertain");
            return unknownDispatched(
              true,
              "Revit reported op.unknown-request during recovery and session incarnation could not be verified unchanged.",
            );
          }

          const classified = classifyWireReply(frame, status, {
            requestId: attempt.requestId,
            key: attempt.key,
            fallbackTarget: attempt.target,
            isRecoveryRead: !isPost,
          });

          // Rule 1: Hold the per-session serial slot until final outcome (or bounded settlement end).
          if (classified.awaitsSettlement) {
            admitted = true;
            yield* Deferred.succeed(active.availability, "reached");
            if (polls >= maxPolls) {
              return unknownDispatched(
                true,
                classified.outcome.kind === "unknown"
                  ? classified.outcome.message
                  : "Revit did not settle this attempt within the bounded settlement window.",
              );
            }
            polls += 1;
            yield* Effect.sleep(pollDelay);
            continue;
          }

          const availabilityValue: AttemptAvailability =
            classified.outcome.kind === "refused"
              ? "not-sent"
              : classified.outcome.kind === "unknown"
                ? "uncertain"
                : "reached";
          yield* Deferred.succeed(active.availability, availabilityValue);
          return yield* persistClassifiedWire(body, classified);
        }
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
          yield* Deferred.succeed(job.active.availability, "not-sent");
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
              const exit = yield* Effect.exit(restore(executeJobOnWire(entry, job)));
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
              if (
                settled.outcome.kind === "succeeded" &&
                (job.attempt.key === "project.home.get" || job.attempt.key === "project.home.set")
              ) {
                const ranTarget = settled.ranOn ?? job.attempt.target;
                const homePath = projectHomeResultPath(settled.outcome.result);
                if (ranTarget && homePath !== undefined) {
                  const cacheKey = projectHomeKey(
                    ranTarget.fence.incarnationId,
                    ranTarget.fence.openId,
                  );
                  if (entry.projectHomes.get(cacheKey) !== homePath) {
                    entry.projectHomes.set(cacheKey, homePath);
                    const currentDoc = entry.documents.get(ranTarget.fence.openId);
                    if (
                      currentDoc &&
                      currentDoc.act.fence.incarnationId === ranTarget.fence.incarnationId &&
                      !currentDoc.isFamilyDocument
                    ) {
                      entry.documents.set(ranTarget.fence.openId, {
                        ...currentDoc,
                        projectHome: homePath,
                      });
                      yield* publishEvent({ type: "roster", roster: buildRoster() });
                    }
                  }
                }
              }
              yield* Deferred.succeed(job.active.availability, "uncertain");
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
                  const frameLineage = decodeLineageEvents(frame.lineage);
                  if (isSnapshot) {
                    if (entry.cursor?.incarnationId !== frame.incarnationId) {
                      entry.projectHomes.clear();
                    }
                    entry.documents.clear();
                    entry.lineage = [...frameLineage];
                  } else {
                    for (const removedId of frame.removedOpenIds ?? []) {
                      entry.documents.delete(removedId);
                      entry.projectHomes.delete(projectHomeKey(frame.incarnationId, removedId));
                    }
                    if (frameLineage.length) {
                      entry.lineage.push(...frameLineage);
                    }
                  }

                  const changedDocs: FleetDocument[] = [];
                  for (const row of frame.documents) {
                    const act = decodeDocumentActTarget(row.key, row.fence);
                    if (!act) continue;
                    const isFamily = row.isFamily ?? row.isFamilyDocument;
                    const homeCacheKey = projectHomeKey(frame.incarnationId, row.openId);
                    if (row.projectHome !== undefined) {
                      entry.projectHomes.set(homeCacheKey, row.projectHome);
                    }
                    const cachedProjectHome = isFamily
                      ? null
                      : entry.projectHomes.has(homeCacheKey)
                        ? entry.projectHomes.get(homeCacheKey)
                        : undefined;
                    const address = decodeDocumentAddress(row);
                    const isModified = row.stamp?.isModified ?? row.isModified ?? undefined;
                    const doc: FleetDocument = {
                      sessionId,
                      act,
                      title: row.title,
                      isActive: row.isActive,
                      changeRevision: row.changeRevision,
                      ...(isFamily !== undefined ? { isFamilyDocument: isFamily } : {}),
                      ...(address !== null || row.address !== undefined || row.path !== undefined
                        ? { address }
                        : {}),
                      ...(cachedProjectHome !== undefined
                        ? { projectHome: cachedProjectHome }
                        : {}),
                      ...(row.path !== undefined ? { path: row.path } : {}),
                      ...(row.centralPath !== undefined ? { centralPath: row.centralPath } : {}),
                      ...(row.persistence !== undefined ? { persistence: row.persistence } : {}),
                      ...(row.window !== undefined ? { window: row.window } : {}),
                      ...(isModified !== undefined ? { isModified } : {}),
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
          projectHomes: new Map(),
          lineage: [],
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
        entry.closed = true;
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
          if (!sameIncarnation(entry.ref, updated)) {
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
          const via = attempt.via?.trim();
          wireBody = JSON.stringify({
            [BridgeWireFields.RequestId]: attempt.requestId,
            [BridgeWireFields.Key]: attempt.key,
            [BridgeWireFields.Body]: attempt.body ?? {},
            ...(attempt.target ? { [BridgeWireFields.Target]: attempt.target } : {}),
            ...(via ? { [BridgeWireFields.Via]: via } : {}),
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
          // Re-check active/settled maps after awaiting roster/session startup so a concurrent
          // cancel or duplicate dispatch cannot race past.
          const racedActive = activeAttempts.get(attempt.requestId);
          if (racedActive) {
            if (
              racedActive.intentSha !== attempt.intentSha ||
              racedActive.sessionId !== attempt.sessionId
            ) {
              return refusedDispatched("Duplicate requestId with conflicting intent or session.");
            }
            return yield* Deferred.await(racedActive.done);
          }
          const racedSettled = settledAttempts.get(attempt.requestId);
          if (racedSettled) {
            if (
              (racedSettled.intentSha !== null && racedSettled.intentSha !== attempt.intentSha) ||
              (racedSettled.sessionId !== null && racedSettled.sessionId !== attempt.sessionId)
            ) {
              return refusedDispatched("Duplicate requestId with conflicting intent or session.");
            }
            return racedSettled.dispatched;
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
        const availability = yield* Deferred.make<AttemptAvailability>();
        const active: ActiveAttempt = {
          requestId: attempt.requestId,
          intentSha: attempt.intentSha,
          sessionId: attempt.sessionId,
          state: "queued",
          cancelRequested: false,
          done,
          availability,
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

      const cancelQueuedAttempt = Effect.fn("RevitFleet.cancelQueuedAttempt")(function* (
        active: ActiveAttempt,
      ) {
        active.cancelRequested = true;
        active.state = "cancelled-before-dispatch";
        activeAttempts.delete(active.requestId);
        const entry = sessions.get(active.sessionId);
        if (entry) {
          const idx = entry.waiting.findIndex((job) => job.active === active);
          if (idx !== -1) entry.waiting.splice(idx, 1);
        }
        rememberSettled(active.requestId, active.intentSha, active.sessionId, cancelledDispatched);
        yield* Deferred.succeed(active.availability, "not-sent");
        yield* Deferred.succeed(active.done, cancelledDispatched);
      });

      const cancel = Effect.fn("RevitFleet.cancel")(function* (requestId: string) {
        const postCancel = (sid: string) =>
          Effect.result(
            transport.exchange(sid, {
              method: "POST",
              path: sdkOpCancelPath(requestId),
            }),
          );

        const postAndRetryIfUnknown = (
          sid: string,
          target: ActiveAttempt | undefined,
        ): Effect.Effect<void> =>
          Effect.gen(function* () {
            const first = yield* postCancel(sid);
            if (first._tag === "Failure") {
              yield* Effect.logWarning(
                `RevitFleet.cancel transport lost for requestId=${requestId} session=${sid} sent=${first.failure.sent}`,
              );
              return;
            }
            const firstFrame = decodeOpFrame(first.success.body);
            if (!firstFrame || !isUnknownRequestFrame(firstFrame, requestId)) return;

            // P-029 / L-M4: re-read activeAttempts in case POST /op/run registered concurrently.
            const liveActive = target ?? activeAttempts.get(requestId);
            if (!liveActive || liveActive.sessionId !== sid) return;

            liveActive.cancelRequested = true;
            if (liveActive.state === "queued") {
              yield* cancelQueuedAttempt(liveActive);
              return;
            }
            if (
              liveActive.state !== "dispatched" &&
              liveActive.settledOutcome?.kind !== "unknown"
            ) {
              return;
            }

            const availability = yield* Deferred.await(liveActive.availability).pipe(
              Effect.timeoutOption(limits.cancelRetryTimeout ?? DEFAULT_CANCEL_RETRY_TIMEOUT),
            );
            if (Option.isSome(availability) && availability.value === "not-sent") return;
            if (
              liveActive.state !== "dispatched" &&
              liveActive.settledOutcome?.kind !== "unknown"
            ) {
              return;
            }

            const retry = yield* postCancel(sid);
            if (retry._tag === "Failure") {
              yield* Effect.logWarning(
                `RevitFleet.cancel retry transport lost for requestId=${requestId} session=${sid} sent=${retry.failure.sent}`,
              );
            }
          });

        const active = activeAttempts.get(requestId);
        if (active) {
          active.cancelRequested = true;
          if (active.state === "queued") {
            yield* cancelQueuedAttempt(active);
            return;
          }
          if (active.state !== "dispatched") return;
          yield* postAndRetryIfUnknown(active.sessionId, active);
          return;
        }

        // Rule 3: Even when requestId is NOT in activeAttempts (post-restart recovery cancel,
        // late cancel after inFlight cleared, or pre-dispatch cancel), record a pre-dispatch
        // cancelled entry if absent AND always POST /op/:id/cancel to live session(s) bypassing slots!
        const existingSettled = settledAttempts.get(requestId);
        if (!existingSettled) {
          rememberSettled(requestId, null, null, cancelledDispatched);
        }

        const targetSessions = new Set<string>();
        const knownSessionId = existingSettled?.sessionId ?? null;
        if (knownSessionId && sessions.has(knownSessionId)) {
          targetSessions.add(knownSessionId);
        } else {
          for (const [sid, entry] of sessions) {
            if (!entry.closed) targetSessions.add(sid);
          }
          const head = yield* Stream.runHead(transport.roster);
          if (Option.isSome(head)) {
            for (const ref of head.value.sessions) {
              targetSessions.add(ref.sessionId);
            }
          }
        }

        if (targetSessions.size === 0) return;
        yield* Effect.forEach([...targetSessions], (sid) => postAndRetryIfUnknown(sid, undefined), {
          concurrency: "unbounded",
          discard: true,
        });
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
