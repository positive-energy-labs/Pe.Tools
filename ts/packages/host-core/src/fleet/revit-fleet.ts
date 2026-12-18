import {
  documentKeySchema,
  sameOpenFence,
  type DocumentActTarget,
  type DocumentLineageEvent,
} from "@pe/host-contracts/agent";
import {
  BridgeWireCodes,
  BridgeWireFields,
  BridgeWireRoutes,
} from "@pe/host-contracts/pe-revit-contract";
import {
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  FiberMap,
  Layer,
  Option,
  PubSub,
  Queue,
  type Scope,
  Stream,
} from "effect";
import {
  BlobStore,
  RevitTransport,
  type BlobRef,
  type RevitRoster,
  type RevitSessionRef,
  type Sha256,
} from "../ports.ts";
import { sameDocumentMark } from "../commands.ts";
import {
  RevitFleet,
  type Attempt,
  type Dispatched,
  type FleetDocument,
  type FleetEvent,
  type FleetRoster,
} from "../services.ts";
import {
  acceptsReportedOpening,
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
const DEFAULT_MAX_LIVE_WAIT: Duration.Input = "10 minutes";
const DEFAULT_CANCEL_RETRY_TIMEOUT: Duration.Input = "1 second";

export interface RevitFleetLimitsConfig {
  readonly maxQueuePerSession: number;
  readonly maxSettledCache: number;
  readonly reconnectDelay: Duration.Input;
  readonly eventBuffer: number;
  readonly pollDelay?: Duration.Input;
  /** Consecutive polls without a live answer (transport lost, `abandoned`, post-dispatch `timed-out`, unresolved codes) before settling `unknown`. */
  readonly maxSettlementPolls?: number;
  /** How long Revit may keep answering `started`/`running` for one attempt before settling `unknown`. */
  readonly maxLiveWait?: Duration.Input;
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
    maxLiveWait: DEFAULT_MAX_LIVE_WAIT,
    cancelRetryTimeout: DEFAULT_CANCEL_RETRY_TIMEOUT,
  }),
});

interface ActiveAttempt {
  readonly requestId: string;
  readonly intentSha: Sha256;
  readonly sessionId: string;
  state: "queued" | "dispatched" | "cancelled-before-dispatch" | "settled";
  readonly cancelRequested: Deferred.Deferred<"send" | "retry">;
  readonly cancelDeliveryDone: Deferred.Deferred<void>;
  readonly done: Deferred.Deferred<Dispatched>;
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
  readonly projectHomes: Map<string, { readonly openId: string; readonly path: string | null }>;
  lineage: DocumentLineageEvent[];
  cursor: { readonly incarnationId: string; readonly seq: number } | null;
  streamLost: boolean;
  connection: string;
  closed: boolean;
  readonly waiting: SlotJob[];
  readonly notify: Queue.Queue<void>;
}

export const projectHomeKey = ({ key, fence }: DocumentActTarget) =>
  JSON.stringify([key, fence.incarnationId, fence.openId, fence.keyEpoch]);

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
          for (const doc of sortedDocs)
            documents.push(
              entry.streamLost || !transportComplete
                ? doc
                : { ...doc, connection: entry.connection },
            );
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
        {
          storeEvidence,
          requiresEvidence,
          awaitsSettlement: _awaitsSettlement,
          ...reply
        }: ClassifiedWireReply,
      ): Effect.fn.Return<Dispatched> {
        let evidence: BlobRef | null = null;
        if (storeEvidence && rawBytes.byteLength > 0) {
          const stored = yield* Effect.result(blobs.put(rawBytes, true));
          if (stored._tag === "Success") {
            evidence = stored.success;
          } else if (requiresEvidence) {
            return unknownDispatched(
              true,
              "Failed to persist verified native wire evidence in BlobStore.",
            );
          }
        } else if (requiresEvidence) {
          return unknownDispatched(
            true,
            "Cannot certify a terminal native outcome from empty wire bytes.",
          );
        }
        return { ...reply, evidence };
      });

      const decodeAndPersistWire = Effect.fn("RevitFleet.decodeAndPersistWire")(function* (
        rawBytes: Uint8Array,
        httpStatus: number,
        expected: {
          readonly requestId: string;
          readonly key?: string;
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

      const pollDelay = limits.pollDelay ?? DEFAULT_POLL_DELAY;
      const maxPolls = limits.maxSettlementPolls ?? DEFAULT_MAX_SETTLEMENT_POLLS;
      const maxLiveWait = Duration.fromInputUnsafe(limits.maxLiveWait ?? DEFAULT_MAX_LIVE_WAIT);
      const deliveryWindow = Duration.times(Duration.fromInputUnsafe(pollDelay), maxPolls + 1);
      const cancelRetryTimeout = limits.cancelRetryTimeout ?? DEFAULT_CANCEL_RETRY_TIMEOUT;
      const postCancelNeedsRetry = Effect.fn("RevitFleet.postCancel")(function* (
        sid: string,
        requestId: string,
      ) {
        const reply = yield* Effect.result(
          transport.exchange(sid, { method: "POST", path: sdkOpCancelPath(requestId) }),
        );
        if (reply._tag === "Failure") {
          yield* Effect.logWarning(
            `RevitFleet.cancel transport lost for requestId=${requestId} session=${sid} sent=${reply.failure.sent}`,
          );
          return true;
        }
        const frame = decodeOpFrame(reply.success.body);
        return (
          frame?.requestId !== requestId ||
          isUnknownRequestFrame(frame, requestId) ||
          frame.verdict === "started" ||
          frame.code === BridgeWireCodes.StillRunning
        );
      });

      const deliverCancel = Effect.fn("RevitFleet.deliverCancel")(function* (
        active: ActiveAttempt,
        first: "send" | "retry",
      ) {
        for (let i = 0; i <= maxPolls; i++) {
          if (i > 0 || first === "retry") yield* Effect.sleep(pollDelay);
          if (!(yield* postCancelNeedsRetry(active.sessionId, active.requestId))) return;
        }
      }, Effect.timeoutOption(deliveryWindow));

      const executeJobOnWire = Effect.fn("RevitFleet.executeJobOnWire")(function* (
        entry: SessionEntry,
        job: SlotJob,
      ): Effect.fn.Return<Dispatched, never, Scope.Scope> {
        const { attempt, wireBody, active } = job;
        const initialRef = entry.ref;
        const reviewed = attempt.reviewed;
        // One sender for this wire attempt, including while its initial POST is held.
        yield* Effect.forkScoped(
          Deferred.await(active.cancelRequested).pipe(
            Effect.flatMap((first) => deliverCancel(active, first)),
            Effect.ensuring(Deferred.succeed(active.cancelDeliveryDone, undefined)),
          ),
        );

        let method: "POST" | "GET" = "POST";
        let admitted = false;
        let reposted = false;
        // Two bounds: `polls` counts consecutive answers that prove no progress (transport lost,
        // `abandoned`, unresolved codes) and resets on every live `started`/`running` frame;
        // `liveSince` caps how long a live, uncancelled attempt may keep the slot.
        let polls = 0;
        let liveSince: number | null = null;

        while (true) {
          if (entry.closed || sessions.get(attempt.sessionId) !== entry) {
            return unknownDispatched(true, "Revit session ended before this attempt settled.");
          }

          const isPost = method === "POST";
          if (isPost && reviewed) {
            const doc = entry.documents.get(reviewed.fence.openId);
            // A chained step's roster may still lag its predecessor's own edits (`reviewedSince` up to
            // the basis that step returned); Revit checks the exact basis. Past it is a foreign edit.
            const since = attempt.reviewedSince ?? reviewed.changeRevision;
            const inWindow =
              doc !== undefined &&
              doc.changeRevision >= since &&
              doc.changeRevision <= reviewed.changeRevision;
            if (
              !transportComplete ||
              entry.streamLost ||
              !doc ||
              !inWindow ||
              !sameDocumentMark(
                {
                  ...doc.act,
                  source: doc.source,
                  changeRevision: reviewed.changeRevision,
                  connection: entry.connection,
                },
                reviewed,
              ) ||
              !attempt.target ||
              attempt.target.key !== reviewed.key ||
              !sameOpenFence(attempt.target.fence, reviewed.fence)
            )
              return refusedDispatched(
                "The reviewed Revit opening or revision changed. Read and plan again.",
              );
          }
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
                if (yield* Deferred.isDone(active.cancelRequested)) {
                  return cancelledDispatched;
                }
                reposted = true;
                method = "POST";
                continue;
              }
            }
            return unknownDispatched(
              true,
              "Revit reported op.unknown-request during recovery and session incarnation could not be verified unchanged.",
            );
          }

          const classified = classifyWireReply(frame, status, {
            requestId: attempt.requestId,
            key: attempt.key,
            isRecoveryRead: !isPost,
          });

          // Rule 1: Hold the per-session serial slot until final outcome (or bounded settlement end).
          if (classified.awaitsSettlement) {
            admitted = true;
            const live =
              (frame.verdict === "started" || frame.verdict === "running") &&
              !(yield* Deferred.isDone(active.cancelRequested));
            if (live) {
              const now = yield* Clock.currentTimeMillis;
              liveSince ??= now;
              if (now - liveSince >= Duration.toMillis(maxLiveWait)) {
                return unknownDispatched(
                  true,
                  `Revit was still running this attempt after ${Duration.format(maxLiveWait)}; inspect opState to recover.`,
                );
              }
              polls = 0;
              yield* Effect.sleep(pollDelay);
              continue;
            }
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

          return yield* persistClassifiedWire(body, classified);
        }
      }, Effect.scoped);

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
                const target = job.attempt.target;
                const path = projectHomeResultPath(settled.outcome.result);
                if (target && path !== undefined && acceptsReportedOpening(target, settled)) {
                  const openId = target.fence.openId;
                  const cacheKey = projectHomeKey(target);
                  if (entry.projectHomes.get(cacheKey)?.path !== path) {
                    entry.projectHomes.set(cacheKey, { openId, path });
                    const current = entry.documents.get(openId);
                    if (
                      current &&
                      !current.isFamilyDocument &&
                      projectHomeKey(current.act) === cacheKey
                    ) {
                      entry.documents.set(openId, { ...current, projectHome: path });
                      yield* publishEvent({ type: "roster", roster: buildRoster() });
                    }
                  }
                }
              }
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

                  // A row that does not decode is a gap, never a skip: skipping it would leave the
                  // prior row current while the cursor moved past the change it carried.
                  const rows = frame.documents.flatMap((row) => {
                    const act = decodeDocumentActTarget(row.key, row.fence);
                    const source = documentKeySchema.safeParse(row.source);
                    const hosts = documentKeySchema.array().nullish().safeParse(row.hosts);
                    return act && source.success && hosts.success
                      ? [{ row, act, source: source.data, hosts: hosts.data ?? undefined }]
                      : [];
                  });
                  if (rows.length !== frame.documents.length) {
                    cursorMismatch = true;
                    return yield* Effect.fail("malformed-document-row" as const);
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
                    if (frame.removedOpenIds?.length) {
                      const removed = new Set(frame.removedOpenIds);
                      for (const id of removed) entry.documents.delete(id);
                      for (const [key, home] of entry.projectHomes) {
                        if (removed.has(home.openId)) entry.projectHomes.delete(key);
                      }
                    }
                    if (frameLineage.length) {
                      entry.lineage.push(...frameLineage);
                    }
                  }

                  const changedDocs: FleetDocument[] = [];
                  for (const { row, act, source, hosts } of rows) {
                    const isFamily = row.isFamily ?? row.isFamilyDocument;
                    const homeCacheKey = projectHomeKey(act);
                    if (row.projectHome !== undefined) {
                      entry.projectHomes.set(homeCacheKey, {
                        openId: row.openId,
                        path: row.projectHome,
                      });
                    }
                    const cachedProjectHome = isFamily
                      ? null
                      : entry.projectHomes.get(homeCacheKey)?.path;
                    const address = decodeDocumentAddress(row);
                    const isModified = row.stamp?.isModified ?? row.isModified ?? undefined;
                    const doc: FleetDocument = {
                      sessionId,
                      act,
                      title: row.title,
                      isActive: row.isActive,
                      changeRevision: row.changeRevision,
                      source,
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
                      ...(hosts !== undefined ? { hosts } : {}),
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
                      entry.connection = crypto.randomUUID();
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
          connection: crypto.randomUUID(),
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
        if (transportComplete && !next.complete)
          for (const entry of sessions.values()) entry.connection = crypto.randomUUID();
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
            ...(attempt.target
              ? {
                  [BridgeWireFields.Target]: attempt.reviewed
                    ? {
                        ...attempt.target,
                        changeRevision: attempt.reviewed.changeRevision,
                        source: attempt.reviewed.source,
                      }
                    : attempt.target,
                }
              : {}),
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
        const active: ActiveAttempt = {
          requestId: attempt.requestId,
          intentSha: attempt.intentSha,
          sessionId: attempt.sessionId,
          state: "queued",
          cancelRequested: yield* Deferred.make<"send" | "retry">(),
          cancelDeliveryDone: yield* Deferred.make<void>(),
          done,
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
          isRecoveryRead: true,
        });
      });

      const cancelQueuedAttempt = Effect.fn("RevitFleet.cancelQueuedAttempt")(function* (
        active: ActiveAttempt,
      ) {
        active.state = "cancelled-before-dispatch";
        activeAttempts.delete(active.requestId);
        const entry = sessions.get(active.sessionId);
        if (entry) {
          const idx = entry.waiting.findIndex((job) => job.active === active);
          if (idx !== -1) entry.waiting.splice(idx, 1);
        }
        rememberSettled(active.requestId, active.intentSha, active.sessionId, cancelledDispatched);
        yield* Deferred.succeed(active.done, cancelledDispatched);
      });

      const cancel = Effect.fn("RevitFleet.cancel")(function* (requestId: string) {
        const signalActive = Effect.fnUntraced(function* (
          active: ActiveAttempt,
          first: "send" | "retry",
        ) {
          if (active.state === "queued") return yield* cancelQueuedAttempt(active);
          if (active.state !== "dispatched") return;
          yield* Deferred.succeed(active.cancelRequested, first);
          yield* Deferred.await(active.cancelDeliveryDone).pipe(
            Effect.timeoutOption(cancelRetryTimeout),
          );
        });

        const active = activeAttempts.get(requestId);
        if (active) return yield* signalActive(active, "send");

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
        yield* Effect.forEach(
          [...targetSessions],
          (sid) =>
            Effect.gen(function* () {
              const retry = yield* postCancelNeedsRetry(sid, requestId).pipe(
                Effect.timeoutOption(cancelRetryTimeout),
              );
              // A run can register while an untracked cancel is on the wire.
              const nowActive = activeAttempts.get(requestId);
              if (Option.isSome(retry) && retry.value && nowActive?.sessionId === sid) {
                yield* signalActive(nowActive, "retry");
              }
            }),
          { concurrency: "unbounded", discard: true },
        );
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
