import {
  sameOpenFence,
  type DocumentActTarget,
  type DocumentKey,
  type DocumentLineageEvent,
} from "@pe/host-contracts/agent";
import {
  DocsCloseResultSchema,
  ResyncRequiredPayloadSchema,
  SSE_EVENT_TYPES,
  TrackedDocumentSummarySchema,
  type OpEnvelope,
  type OpRequestEnvelope,
  type SseEventEnvelope,
  type TrackedDocumentSummary,
} from "@pe/revit-client/protocol";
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
  Result,
  Schema,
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
import { sameJson } from "../journal/json.ts";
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
  buildOpRequestEnvelope,
  classifyOpEnvelope,
  decodeLineagePayload,
  encodeOpEnvelopeBytes,
  isUnknownRequestEnvelope,
  liveProjectHome,
  projectBindingSchema,
  SDK_OP_BODY_LIMIT,
  trackedDocumentToFleet,
  utf8ByteLength,
  type ClassifiedWireReply,
  type ProjectBinding,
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
  readonly maxSettlementPolls?: number;
  readonly maxLiveWait?: Duration.Input;
  readonly cancelRetryTimeout?: Duration.Input;
}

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
  readonly request: OpRequestEnvelope;
  readonly active: ActiveAttempt;
}

interface SessionEntry {
  ref: RevitSessionRef;
  readonly documents: Map<string, FleetDocument>;
  readonly projectHomes: Map<
    string,
    { readonly openId: string; readonly path: string | null; readonly binding?: ProjectBinding }
  >;
  lineage: DocumentLineageEvent[];
  readonly lineageSeq: Map<string, number>;
  readonly keyEpochs: Map<string, { readonly key: DocumentKey; readonly epoch: number }>;
  readonly pendingKeyTransitions: Map<
    string,
    {
      readonly fromKey: DocumentKey;
      readonly fromEpoch: number;
      readonly toKey: DocumentKey;
      readonly toEpoch: number;
    }
  >;
  cursor: number;
  streamLost: boolean;
  connection: string;
  closed: boolean;
  readonly waiting: SlotJob[];
  readonly notify: Queue.Queue<void>;
}

export const projectHomeKey = ({ key, fence }: DocumentActTarget) =>
  JSON.stringify([key, fence.incarnationId, fence.openId, fence.keyEpoch]);

const decodeProjectBinding = Schema.decodeUnknownResult(projectBindingSchema);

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

      const persistClassifiedEnvelope = Effect.fn("RevitFleet.persistClassifiedEnvelope")(
        function* (
          envelope: OpEnvelope,
          {
            storeEvidence,
            requiresEvidence,
            awaitsSettlement: _awaitsSettlement,
            ...reply
          }: ClassifiedWireReply,
        ): Effect.fn.Return<Dispatched> {
          const rawBytes = encodeOpEnvelopeBytes(envelope);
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
        },
      );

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
        const reply = yield* Effect.result(transport.cancelOp(sid, requestId));
        if (reply._tag === "Failure") {
          yield* Effect.logWarning(
            `RevitFleet.cancel transport lost for requestId=${requestId} session=${sid} sent=${reply.failure.sent}`,
          );
          return true;
        }
        const res = reply.success;
        return !res.alreadySettled && !res.cancelRequested;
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
        const { attempt, request, active } = job;
        const initialRef = entry.ref;
        const reviewed = attempt.reviewed;
        yield* Effect.forkScoped(
          Deferred.await(active.cancelRequested).pipe(
            Effect.flatMap((first) => deliverCancel(active, first)),
            Effect.ensuring(Deferred.succeed(active.cancelDeliveryDone, undefined)),
          ),
        );

        let invoking = true;
        let admitted = false;
        let reposted = false;
        let polls = 0;
        let liveSince: number | null = null;

        const recoverFinalClaim = Effect.fnUntraced(function* (fallbackMessage: string) {
          const recovered = yield* Effect.result(
            transport.getOp(attempt.sessionId, attempt.requestId),
          );
          if (recovered._tag !== "Success") return unknownDispatched(true, fallbackMessage);
          const envelope = recovered.success;
          if (isUnknownRequestEnvelope(envelope, attempt.requestId)) {
            return unknownDispatched(true, fallbackMessage);
          }
          const classified = classifyOpEnvelope(envelope, {
            requestId: attempt.requestId,
            opName: attempt.key,
          });
          if (classified.awaitsSettlement) return unknownDispatched(true, fallbackMessage);
          return yield* persistClassifiedEnvelope(envelope, classified);
        });

        while (true) {
          if (entry.closed || sessions.get(attempt.sessionId) !== entry) {
            if (!invoking) {
              return yield* recoverFinalClaim("Revit session ended before this attempt settled.");
            }
            return unknownDispatched(true, "Revit session ended before this attempt settled.");
          }

          const isInvoke = invoking;
          if (isInvoke && reviewed) {
            const doc = entry.documents.get(reviewed.fence.openId);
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

          const rpcResult = yield* Effect.result(
            isInvoke
              ? transport.invokeOp(attempt.sessionId, request)
              : transport.getOp(attempt.sessionId, attempt.requestId),
          );
          invoking = false;

          if (rpcResult._tag === "Failure") {
            const lost = rpcResult.failure;
            if (isInvoke && !admitted && lost.sent === "not-sent") {
              return refusedDispatched("Revit session was unreachable before dispatch.");
            }
            if (isInvoke) {
              if (polls >= maxPolls) {
                return unknownDispatched(
                  true,
                  "Transport lost after sending attempt to Revit; inspect opState to recover.",
                );
              }
              polls += 1;
              continue;
            }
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

          const envelope = rpcResult.success;

          if (!isInvoke && isUnknownRequestEnvelope(envelope, attempt.requestId)) {
            if (!admitted && !reposted) {
              const sameLive = yield* isSameLiveIncarnation(entry, initialRef);
              if (sameLive) {
                if (yield* Deferred.isDone(active.cancelRequested)) {
                  return cancelledDispatched;
                }
                reposted = true;
                invoking = true;
                continue;
              }
            }
            return unknownDispatched(
              true,
              "Revit reported OP_NOT_FOUND during recovery and session incarnation could not be verified unchanged.",
            );
          }

          const classified = classifyOpEnvelope(envelope, {
            requestId: attempt.requestId,
            opName: attempt.key,
          });

          if (classified.awaitsSettlement) {
            admitted = true;
            const live =
              (envelope.verdict === "pending" || envelope.verdict === "running") &&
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

          return yield* persistClassifiedEnvelope(envelope, classified);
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
                job.attempt.key.startsWith("project.home.")
              ) {
                const target = job.attempt.target;
                const decoded = decodeProjectBinding(settled.outcome.result);
                if (Result.isFailure(decoded))
                  yield* Effect.logWarning(
                    `Revit's answer to ${job.attempt.key} was not used: ${decoded.failure.message}`,
                  );
                const binding = Result.getOrUndefined(decoded);
                if (target && binding && acceptsReportedOpening(target, settled)) {
                  const openId = target.fence.openId;
                  const cacheKey = projectHomeKey(target);
                  const path = liveProjectHome(binding);
                  if (
                    JSON.stringify(entry.projectHomes.get(cacheKey)?.binding) !==
                    JSON.stringify(binding)
                  ) {
                    entry.projectHomes.set(cacheKey, { openId, path, binding });
                    const current = entry.documents.get(openId);
                    if (
                      current &&
                      !current.isFamilyDocument &&
                      projectHomeKey(current.act) === cacheKey
                    ) {
                      entry.documents.set(openId, {
                        ...current,
                        projectHome: path,
                        projectBinding: binding,
                      });
                      yield* publishEvent({ type: "roster", roster: buildRoster() });
                    }
                  }
                }
              }
              const touch = settled.outcome.kind === "succeeded" ? settled.outcome.touched : null;
              const { before, after } =
                (touch?.kind === "wrote" && !touch.record.overlapped && touch.record) || {};
              const held = before && entry.documents.get(before.basis.fence.openId);
              const at = (r: number) => held && { ...held.act, source: held.source, revision: r };
              if (
                held &&
                after &&
                sameJson(before.basis, at(held.changeRevision)) &&
                sameJson(after.basis, at(after.basis.revision)) &&
                after.basis.revision > held.changeRevision
              ) {
                const moved: FleetDocument = {
                  ...held,
                  changeRevision: after.basis.revision,
                  ...(held.sdkFence
                    ? { sdkFence: { ...held.sdkFence, revisionSequence: after.basis.revision } }
                    : {}),
                };
                entry.documents.set(held.act.fence.openId, moved);
                yield* publishEvent({ type: "roster", roster: buildRoster() });
                yield* publishEvent({ type: "document-changed", document: moved });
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

      const openingEpochKey = (incarnationId: string, openId: string) =>
        `${incarnationId}\0${openId}`;

      const resolveKeyEpoch = (
        entry: SessionEntry,
        incarnationId: string,
        openId: string,
        key: DocumentKey,
        forcedEpoch?: number,
      ): number => {
        const slot = openingEpochKey(incarnationId, openId);
        const existing = entry.keyEpochs.get(slot);
        if (forcedEpoch !== undefined) {
          entry.keyEpochs.set(slot, { key, epoch: forcedEpoch });
          return forcedEpoch;
        }
        if (!existing) {
          entry.keyEpochs.set(slot, { key, epoch: 0 });
          return 0;
        }
        if (existing.key !== key) {
          const next = existing.epoch + 1;
          entry.keyEpochs.set(slot, { key, epoch: next });
          entry.pendingKeyTransitions.set(slot, {
            fromKey: existing.key,
            fromEpoch: existing.epoch,
            toKey: key,
            toEpoch: next,
          });
          return next;
        }
        return existing.epoch;
      };

      const upsertTrackedDoc = (
        entry: SessionEntry,
        summary: TrackedDocumentSummary,
        forcedKeyEpoch?: number,
      ): { readonly doc: FleetDocument; readonly changed: boolean } | null => {
        const openId = String(summary.fence.openSequence);
        const keyEpoch = resolveKeyEpoch(
          entry,
          summary.fence.openIncarnationId,
          openId,
          summary.key.id as DocumentKey,
          forcedKeyEpoch,
        );
        const mapped = trackedDocumentToFleet(entry.ref.sessionId, summary, undefined, keyEpoch);
        if (!mapped) return null;
        const prev = entry.documents.get(openId);
        const cached = entry.projectHomes.get(projectHomeKey(mapped.act));
        const withHome: FleetDocument =
          cached && !mapped.isFamilyDocument
            ? {
                ...mapped,
                projectHome: cached.path,
                ...(cached.binding ? { projectBinding: cached.binding } : {}),
              }
            : mapped;
        const ahead =
          prev &&
          projectHomeKey(prev.act) === projectHomeKey(withHome.act) &&
          prev.changeRevision > withHome.changeRevision
            ? prev
            : null;
        const doc: FleetDocument = ahead
          ? {
              ...withHome,
              changeRevision: ahead.changeRevision,
              source: ahead.source,
              ...(ahead.sdkFence ? { sdkFence: ahead.sdkFence } : {}),
            }
          : withHome;
        entry.documents.set(openId, doc);
        return { doc, changed: prev !== undefined && doc.changeRevision > prev.changeRevision };
      };

      const snapshotDocuments = Effect.fn("RevitFleet.snapshotDocuments")(function* (
        entry: SessionEntry,
      ) {
        const docs = yield* transport.listDocs(entry.ref.sessionId);
        const previous = new Map(entry.documents);
        entry.documents.clear();
        const changedDocs: FleetDocument[] = [];
        for (const summary of docs) {
          const openId = String(summary.fence.openSequence);
          const prev = previous.get(openId);
          const keyEpoch = resolveKeyEpoch(
            entry,
            summary.fence.openIncarnationId,
            openId,
            summary.key.id as DocumentKey,
          );
          const mapped = trackedDocumentToFleet(entry.ref.sessionId, summary, undefined, keyEpoch);
          if (!mapped) continue;
          const cached = entry.projectHomes.get(projectHomeKey(mapped.act));
          const withHome: FleetDocument = {
            ...mapped,
            ...(cached && !mapped.isFamilyDocument
              ? {
                  projectHome: cached.path,
                  ...(cached.binding ? { projectBinding: cached.binding } : {}),
                }
              : {}),
          };
          const ahead =
            prev &&
            projectHomeKey(prev.act) === projectHomeKey(withHome.act) &&
            prev.changeRevision > withHome.changeRevision
              ? prev
              : null;
          const doc: FleetDocument = ahead
            ? {
                ...withHome,
                changeRevision: ahead.changeRevision,
                source: ahead.source,
                ...(ahead.sdkFence ? { sdkFence: ahead.sdkFence } : {}),
              }
            : withHome;
          entry.documents.set(openId, doc);
          if (prev && doc.changeRevision > prev.changeRevision) changedDocs.push(doc);
        }
        entry.streamLost = false;
        yield* publishEvent({ type: "roster", roster: buildRoster() });
        for (const doc of changedDocs) {
          yield* publishEvent({ type: "document-changed", document: doc });
        }
      });

      const handleSdkEvent = Effect.fn("RevitFleet.handleSdkEvent")(function* (
        entry: SessionEntry,
        evt: SseEventEnvelope,
      ) {
        if (evt.eventType === SSE_EVENT_TYPES.resyncRequired) {
          const resync = ResyncRequiredPayloadSchema.safeParse(evt.payload);
          if (resync.success && resync.data.latestCursor > entry.cursor) {
            entry.cursor = resync.data.latestCursor;
          }
          entry.connection = crypto.randomUUID();
          yield* snapshotDocuments(entry);
          return;
        }
        if (evt.cursor > entry.cursor) entry.cursor = evt.cursor;
        if (
          evt.eventType === SSE_EVENT_TYPES.docOpened ||
          evt.eventType === SSE_EVENT_TYPES.docChanged
        ) {
          const parsed = TrackedDocumentSummarySchema.safeParse(evt.payload);
          const updated = parsed.success ? upsertTrackedDoc(entry, parsed.data) : null;
          if (!updated) {
            entry.streamLost = true;
            entry.connection = crypto.randomUUID();
            yield* publishEvent({ type: "roster", roster: buildRoster() });
            return;
          }
          entry.streamLost = false;
          yield* publishEvent({ type: "roster", roster: buildRoster() });
          if (evt.eventType === SSE_EVENT_TYPES.docChanged || updated.changed) {
            yield* publishEvent({ type: "document-changed", document: updated.doc });
          }
          return;
        }
        if (evt.eventType === SSE_EVENT_TYPES.docClosed) {
          const parsed = DocsCloseResultSchema.safeParse(evt.payload);
          if (!parsed.success) return;
          const removedIds = new Set(parsed.data.removedOpenIds ?? []);
          for (const [openId, doc] of [...entry.documents.entries()]) {
            if (removedIds.has(openId) || doc.act.key === parsed.data.documentKeyId) {
              const slot = openingEpochKey(doc.act.fence.incarnationId, openId);
              entry.documents.delete(openId);
              entry.keyEpochs.delete(slot);
              entry.pendingKeyTransitions.delete(slot);
              for (const [cacheKey, home] of entry.projectHomes) {
                if (home.openId === openId) entry.projectHomes.delete(cacheKey);
              }
            }
          }
          entry.streamLost = false;
          yield* publishEvent({ type: "roster", roster: buildRoster() });
          return;
        }
        if (evt.eventType === SSE_EVENT_TYPES.docLineage) {
          const sdkDoc =
            evt.payload && typeof evt.payload === "object" && "document" in evt.payload
              ? TrackedDocumentSummarySchema.safeParse(
                  (evt.payload as { readonly document?: unknown }).document,
                )
              : null;
          const incId = sdkDoc?.success ? sdkDoc.data.fence.openIncarnationId : undefined;
          const openId = sdkDoc?.success ? String(sdkDoc.data.fence.openSequence) : undefined;
          const nextSeq = incId ? (entry.lineageSeq.get(incId) ?? 0) + 1 : undefined;
          const slot = incId && openId ? openingEpochKey(incId, openId) : undefined;
          const pending = slot ? entry.pendingKeyTransitions.get(slot) : undefined;
          const priorSlot = slot ? entry.keyEpochs.get(slot) : undefined;
          const prevKeyId =
            evt.payload &&
            typeof evt.payload === "object" &&
            "previousDocumentKeyId" in evt.payload &&
            typeof (evt.payload as { readonly previousDocumentKeyId?: unknown })
              .previousDocumentKeyId === "string"
              ? ((evt.payload as { readonly previousDocumentKeyId: string })
                  .previousDocumentKeyId as DocumentKey)
              : undefined;
          const toKeyId = sdkDoc?.success ? (sdkDoc.data.key.id as DocumentKey) : undefined;
          const matchedPending =
            pending &&
            toKeyId !== undefined &&
            pending.toKey === toKeyId &&
            (prevKeyId === undefined || pending.fromKey === prevKeyId)
              ? pending
              : undefined;
          if (matchedPending && slot) {
            entry.pendingKeyTransitions.delete(slot);
          }
          const fromKeyEpoch = matchedPending ? matchedPending.fromEpoch : (priorSlot?.epoch ?? 0);
          const toKeyEpoch = matchedPending
            ? matchedPending.toEpoch
            : sdkDoc?.success && priorSlot && priorSlot.key === toKeyId
              ? priorSlot.epoch
              : fromKeyEpoch + 1;
          const ev = decodeLineagePayload(evt.payload, {
            seq: nextSeq,
            cursor: evt.cursor,
            ...(sdkDoc?.success ? { fromKeyEpoch, toKeyEpoch } : {}),
          });
          if (ev) {
            entry.lineageSeq.set(
              ev.incarnationId,
              Math.max(entry.lineageSeq.get(ev.incarnationId) ?? 0, ev.seq),
            );
            entry.lineage.push(ev);
          }
          if (sdkDoc?.success) {
            upsertTrackedDoc(entry, sdkDoc.data, ev?.toFence?.keyEpoch ?? toKeyEpoch);
          }
          entry.streamLost = false;
          yield* publishEvent({ type: "roster", roster: buildRoster() });
        }
      });

      const watchSession = (entry: SessionEntry): Effect.Effect<void> =>
        Effect.forever(
          Effect.suspend(() =>
            snapshotDocuments(entry).pipe(
              Effect.andThen(
                transport
                  .events(entry.ref.sessionId, entry.cursor)
                  .pipe(Stream.runForEach((evt) => handleSdkEvent(entry, evt))),
              ),
              Effect.matchEffect({
                onSuccess: () =>
                  Effect.gen(function* () {
                    if (!entry.streamLost) {
                      entry.streamLost = true;
                      entry.connection = crypto.randomUUID();
                      yield* publishEvent({ type: "roster", roster: buildRoster() });
                    }
                  }),
                onFailure: () =>
                  Effect.gen(function* () {
                    if (!entry.streamLost) {
                      entry.streamLost = true;
                      entry.connection = crypto.randomUUID();
                      yield* publishEvent({ type: "roster", roster: buildRoster() });
                    }
                  }),
              }),
              Effect.andThen(Effect.sleep(limits.reconnectDelay)),
            ),
          ),
        );

      const startSession = Effect.fn("RevitFleet.startSession")(function* (ref: RevitSessionRef) {
        const notify = yield* Queue.sliding<void>(1);
        const entry: SessionEntry = {
          ref,
          documents: new Map(),
          projectHomes: new Map(),
          lineage: [],
          lineageSeq: new Map(),
          keyEpochs: new Map(),
          pendingKeyTransitions: new Map(),
          cursor: 0,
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

        let request: OpRequestEnvelope;
        try {
          const liveDoc = attempt.target
            ? entry.documents.get(attempt.target.fence.openId)
            : undefined;
          request = buildOpRequestEnvelope(attempt, liveDoc);
          const wireBytes = utf8ByteLength(JSON.stringify(request));
          if (wireBytes > SDK_OP_BODY_LIMIT) {
            return refusedDispatched("Native dispatch exceeds the 16 MiB body limit.");
          }
        } catch (error) {
          return refusedDispatched(
            error instanceof Error
              ? error.message
              : "Attempt payload could not be serialized as JSON.",
          );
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
        entry.waiting.push({ attempt, request, active });
        Queue.offerUnsafe(entry.notify, undefined);

        return yield* Deferred.await(done);
      });

      const opState = Effect.fn("RevitFleet.opState")(function* (
        sessionId: string,
        requestId: string,
      ): Effect.fn.Return<Dispatched> {
        const rpcResult = yield* Effect.result(transport.getOp(sessionId, requestId));
        if (rpcResult._tag === "Failure") {
          const lost = rpcResult.failure;
          return unknownDispatched(
            lost.sent !== "not-sent",
            "Transport lost while querying Revit opState.",
          );
        }
        const envelope = rpcResult.success;
        const classified = classifyOpEnvelope(envelope, { requestId });
        return yield* persistClassifiedEnvelope(envelope, classified);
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
