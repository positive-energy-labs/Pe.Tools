import { documentActTargetSchema, documentKeySchema, sameOpenFence } from "@pe/agent-contracts";
import { BridgeWireCodes, BridgeWireRoutes } from "@pe/host-contracts/pe-revit-contract";
import { BridgeError, type HostBridgeEvent } from "@pe/host-internal/bridge";
import {
  CANCEL_OPERATION_KEY,
  completeBridgeRequest,
  type Connection,
  type makeDispatcher,
  type Session,
} from "@pe/host-internal/dispatch";
import { Clock, Deferred, Effect, FiberMap, Ref, Stream } from "effect";
import { z } from "zod";
import { dispatchRefusal, markDispatched, recordDecodedTerminal } from "./action-dispatch.ts";
import {
  applySdkInventory,
  rosterChange,
  rosterKeys,
  sdkInventoryState,
  type SdkInventory,
} from "./bridge-inventory.ts";
import { hostOwnership } from "./host-ownership.ts";
import { SdkBridgeDiscovery, type SdkBridgeSession } from "./sdk-bridge-discovery.ts";
import {
  decodeSdkTerminal,
  followSdkOp,
  isUnresolvedSdkFrame,
  sdkBridgeEvents,
  sdkBridgeOp,
  sdkFailureStatus,
  sdkNotDispatched,
  sdkOpPath,
  SDK_OP_BODY_LIMIT,
  type SdkOpAvailability,
} from "./sdk-bridge-transport.ts";
import { recordRevitConnection } from "./update-startup.ts";

const CANCEL_TARGET = z.object({ requestId: z.string().min(1) });
const EVENT_NAMES = new Set([
  "snapshot",
  "Opened",
  "Closed",
  "Saved",
  "ViewActivated",
  "KeyChanged",
  "DocumentChanged",
  "ModalChanged",
  "RosterChanged",
]);
const NO_METRICS = {
  requestBytes: 0,
  responseBytes: 0,
  revitExecutionMs: 0,
  roundTripMs: 0,
  serializationMs: 0,
};

/** Retain the Host's admission/queue and translate its native request at the SDK boundary. */
export const attachSdkBridge = Effect.fn("RevitBridge.attachSdkBridge")(function* (
  dispatcher: Effect.Success<ReturnType<typeof makeDispatcher>>,
  emit: (event: HostBridgeEvent) => Effect.Effect<void>,
) {
  const discover = yield* SdkBridgeDiscovery;
  const watchers = yield* FiberMap.make<string>();
  const online = new Map<string, SdkInventory>();

  const watch = Effect.fn("RevitBridge.watchSdkSession")(function* (endpoint: SdkBridgeSession) {
    const { sessionId, processId, processStartUtcUnixMs, sdkSessionId } = endpoint;
    let inventory: SdkInventory | undefined;
    let session: Session | undefined;
    const ops = yield* FiberMap.make<string>();
    const ready = new Map<string, Deferred.Deferred<SdkOpAvailability>>();
    const connection: Connection = {
      epoch: 0,
      lane: hostOwnership.lane,
      sourceRoot: hostOwnership.sourceRoot,
      installedRoot: hostOwnership.installedRoot,
      serviceName: hostOwnership.serviceName,
      sdkSessionId,
      buildStamp: null,
      send: Effect.fn("RevitBridge.sendSdkOp")(function* (frame, beforeWrite) {
        const request = frame.request;
        const live = session;
        if (!request || !live) return;
        const { requestId, payloadJson, operationKey, targetDocumentKey, targetDocumentFence } =
          request;
        const mailbox = (yield* Ref.get(live.requests)).get(requestId);
        if (!mailbox) return;
        const refuse = (message: string, status = 409) =>
          new BridgeError(message, status, { notDispatched: true });
        const fail = (error: BridgeError) =>
          Effect.andThen(
            mailbox.terminal
              ? Deferred.succeed(
                  mailbox.terminal,
                  error.nativeOutcome ?? "unknown-until-reconciled",
                )
              : Effect.void,
            Deferred.fail(mailbox.reply, error),
          );
        const complete = (
          value: unknown,
          act: ReturnType<typeof documentActTargetSchema.parse> | null,
        ) =>
          completeBridgeRequest(
            live.requests,
            {
              ok: true,
              requestId,
              payloadJson: JSON.stringify(value),
              resolvedDocumentKey: act?.key ?? null,
              resolvedFence: act?.fence ?? null,
              metrics: NO_METRICS,
            },
            connection.epoch,
          );
        const payload: unknown = JSON.parse(payloadJson ?? "{}");
        if (operationKey === CANCEL_OPERATION_KEY) {
          const cancel = CANCEL_TARGET.safeParse(payload);
          if (!cancel.success) {
            yield* fail(refuse("Cancellation requires the original request ID", 400));
            return;
          }
          const id = cancel.data.requestId;
          // A host-queued cancel remains local. A cancel racing the first POST waits until
          // the SDK can name the original request, then uses its out-of-band endpoint.
          const posting = ready.get(id);
          if (posting) {
            const state = yield* Deferred.await(posting);
            if (state === "not-sent") {
              yield* complete(
                { requestId: id, cancelled: false, message: "The request did not reach Revit." },
                null,
              );
              return;
            }
            if (state === "uncertain") {
              yield* fail(new BridgeError("Revit did not confirm cancellation", 503));
              return;
            }
          }
          const result = yield* Effect.result(
            sdkBridgeOp(endpoint, sdkOpPath(id) + BridgeWireRoutes.OpCancelSuffix, "POST"),
          );
          if (result._tag === "Failure" || result.success.requestId !== id) {
            yield* fail(new BridgeError("Revit did not confirm cancellation", 503));
            return;
          }
          const cancelled =
            result.success.verdict === "cancelled" ||
            result.success.code === BridgeWireCodes.StillRunning;
          yield* complete(
            {
              requestId: id,
              cancelled,
              message:
                result.success.detail ??
                (cancelled
                  ? "Revit accepted cancellation."
                  : "The request is no longer cancellable."),
            },
            null,
          );
          return;
        }

        // A duplicate waiter joins the same mailbox. The SDK also deduplicates across lost replies.
        if (ready.has(requestId)) return;
        const fence =
          targetDocumentFence ??
          inventory?.documents.values().find((row) => row.key === targetDocumentKey)?.fence;
        const target =
          documentActTargetSchema.safeParse({ key: targetDocumentKey, fence }).data ?? null;
        if (!online.has(sessionId) || (targetDocumentKey && !target)) {
          yield* fail(
            refuse("The SDK document inventory is unavailable or the opening has changed"),
          );
          return;
        }
        const body = JSON.stringify({
          requestId,
          key: operationKey,
          body: payload,
          ...(target ? { target } : {}),
        });
        if (Buffer.byteLength(body) > SDK_OP_BODY_LIMIT) {
          yield* fail(refuse("Native dispatch exceeds the SDK's 16 MiB body limit", 413));
          return;
        }
        const invalid = beforeWrite?.();
        if (invalid) return yield* invalid;
        const available = yield* Deferred.make<SdkOpAvailability>();
        ready.set(requestId, available);
        let sent = false;
        yield* FiberMap.run(
          ops,
          requestId,
          Effect.gen(function* () {
            // Journal admission already committed this step UUID. Commit its dispatch stamp
            // before the first POST so a crash cannot leave an unidentifiable native attempt.
            const stamp = yield* Effect.result(
              Effect.tryPromise({
                try: () => markDispatched(requestId, "bridge"),
                catch: () => refuse("The action journal could not record native dispatch", 503),
              }),
            );
            if (stamp._tag === "Failure") {
              yield* fail(stamp.failure);
              return;
            }
            const refusal = yield* Effect.tryPromise({
              try: () => dispatchRefusal(requestId),
              catch: () => refuse("The action journal could not confirm native dispatch", 503),
            }).pipe(Effect.result);
            if (refusal._tag === "Failure") {
              yield* fail(refusal.failure);
              return;
            }
            if (refusal.success) {
              yield* fail(
                refuse(refusal.success.message, refusal.success.kind === "cancelled" ? 499 : 409),
              );
              return;
            }
            if (
              !online.has(sessionId) ||
              (target &&
                !inventory?.documents
                  .values()
                  .some((row) => row.key === target.key && sameOpenFence(row.fence, target.fence)))
            ) {
              yield* fail(refuse("The SDK document inventory changed before dispatch"));
              return;
            }
            sent = true;
            let reconciling = false;
            const answer = yield* followSdkOp(
              endpoint,
              requestId,
              operationKey,
              body,
              available,
              (frame) =>
                Effect.gen(function* () {
                  reconciling = true;
                  const message = frame.detail ?? "The SDK still owes the final native outcome";
                  const evidence = decodeSdkTerminal(frame);
                  if (evidence)
                    yield* Effect.tryPromise(() => recordDecodedTerminal(requestId, evidence)).pipe(
                      Effect.ignore,
                    );
                  yield* completeBridgeRequest(
                    live.requests,
                    {
                      requestId,
                      ok: false,
                      statusCode: 504,
                      errorMessage: message,
                      resolvedDocumentKey: null,
                      resolvedFence: null,
                      metrics: NO_METRICS,
                      issues: [
                        {
                          instancePath: "$",
                          code:
                            frame.verdict === "timed-out" ? "TimedOut" : "AbandonedStillRunning",
                          message,
                          severity: "error",
                        },
                      ],
                    },
                    connection.epoch,
                  );
                }),
            );
            if (isUnresolvedSdkFrame(answer)) {
              if (reconciling) return;
              yield* fail(
                new BridgeError(
                  answer.detail ?? "The SDK cannot recover the original native attempt",
                  409,
                  {
                    nativeOutcome: answer.code,
                    uncertainty: "lost-response",
                  },
                ),
              );
              return;
            }
            const receipt = decodeSdkTerminal(answer);
            const recorded = yield* Effect.result(
              Effect.tryPromise({
                try: () =>
                  recordDecodedTerminal(requestId, receipt ?? { bridgeReply: "invalid-touched" }),
                catch: () =>
                  new BridgeError("The action journal could not record the SDK result", 503, {
                    uncertainty: "lost-response",
                  }),
              }),
            );
            if (reconciling) {
              const now = yield* Clock.currentTimeMillis;
              yield* dispatcher.settleTerminal(live, {
                requestId,
                outcome:
                  answer.verdict === "cancelled"
                    ? "Cancelled"
                    : answer.verdict === "ok"
                      ? "Succeeded"
                      : "Failed",
                startedAtUnixMs: now,
                completedAtUnixMs: now,
              });
              return;
            }
            if (recorded._tag === "Failure") {
              yield* fail(recorded.failure);
              return;
            }
            if (!receipt) {
              yield* fail(
                new BridgeError("Revit returned malformed touched or evidence data", 502, {
                  uncertainty: "lost-response",
                }),
              );
            } else if (answer.verdict === "ok") {
              yield* complete(answer.result, target);
            } else {
              const notDispatched = sdkNotDispatched(answer);
              yield* fail(
                new BridgeError(
                  answer.detail ?? `Revit answered ${answer.verdict}`,
                  sdkFailureStatus(answer.verdict),
                  {
                    nativeOutcome: answer.code,
                    ...(notDispatched ? { notDispatched: true } : { dispatched: true }),
                  },
                ),
              );
            }
          }).pipe(
            Effect.ensuring(
              Effect.suspend(() =>
                Effect.andThen(
                  Deferred.succeed(available, sent ? "uncertain" : "not-sent"),
                  Effect.sync(() => {
                    ready.delete(requestId);
                  }),
                ),
              ),
            ),
          ),
        );
      }),
    };

    const disconnected = Effect.fn("RevitBridge.sdkDisconnected")(function* () {
      if (!session || !online.delete(sessionId)) return;
      const state = yield* Ref.get(session.state);
      yield* emit({
        sessionId,
        kind: "disconnected",
        docTitle: state.activeDocumentTitle,
        documents: rosterKeys(state),
      });
    });
    const connected = Effect.fn("RevitBridge.sdkConnected")(function* () {
      if (!session || !inventory || online.has(sessionId)) return;
      online.set(sessionId, inventory);
      const state = yield* Ref.get(session.state);
      recordRevitConnection(sdkSessionId);
      yield* emit({
        sessionId,
        kind: "connected",
        docTitle: state.activeDocumentTitle,
        documents: rosterKeys(state),
      });
    });
    yield* Effect.forever(
      Effect.suspend(() =>
        sdkBridgeEvents(endpoint, inventory, connected()).pipe(
          Stream.runForEach(
            Effect.fn("RevitBridge.inventoryEvent")(function* ({ event, id, data }) {
              if (
                !EVENT_NAMES.has(event) ||
                id !== `${data.incarnationId}:${data.seq}` ||
                data.seq < 0 ||
                (event !== "snapshot" &&
                  (data.incarnationId !== inventory?.incarnationId ||
                    data.seq !== inventory.seq + 1)) ||
                data.documents.some(
                  (row) =>
                    row.fence.incarnationId !== data.incarnationId ||
                    row.fence.openId !== row.openId,
                )
              )
                return yield* Effect.fail("SDK event does not match the inventory cursor");
              const before = session ? yield* Ref.get(session.state) : undefined;
              const now = yield* Clock.currentTimeMillis;
              inventory = applySdkInventory(inventory, event, data);
              const state = sdkInventoryState(inventory, endpoint.year, now);
              if (session) yield* Ref.set(session.state, state);
              else
                session = yield* dispatcher.register({
                  sessionId,
                  processId,
                  processStartUtcUnixMs,
                  connection,
                  state,
                });
              yield* connected();
              online.set(sessionId, inventory);
              yield* dispatcher.notifyFleetChange;
              if (before) yield* emit(rosterChange(sessionId, before, state));
              if (event === "DocumentChanged")
                yield* emit({
                  sessionId,
                  kind: "event",
                  eventName: "document-changed",
                  documents: rosterKeys(state),
                  changedDocuments: data.documents.flatMap(
                    (row) => documentKeySchema.safeParse(row.key).data ?? [],
                  ),
                });
              if (event === "ModalChanged" || event === "snapshot")
                yield* emit({
                  sessionId,
                  kind: "event",
                  eventName: "modal-changed",
                  payloadJson: JSON.stringify(data.modal),
                });
            }),
          ),
          Effect.ignore,
          Effect.ensuring(disconnected()),
          Effect.andThen(Effect.sleep("500 millis")),
        ),
      ),
    ).pipe(
      Effect.ensuring(
        Effect.suspend(() => (session ? dispatcher.endIncarnation(session) : Effect.void)),
      ),
    );
  }, Effect.scoped);

  const watched = new Map<string, SdkBridgeSession>();
  yield* Effect.forever(
    Effect.gen(function* () {
      const result = yield* Effect.result(discover);
      if (result._tag === "Success") {
        const { sessions, unreadable, complete } = result.success;
        const found = new Map(sessions.map((endpoint) => [endpoint.sessionId, endpoint]));
        for (const [id, endpoint] of watched) {
          const next = found.get(id);
          if (!next && (!complete || unreadable.has(id))) continue;
          if (
            next?.instanceId === endpoint.instanceId &&
            next.port === endpoint.port &&
            next.token === endpoint.token
          )
            continue;
          yield* FiberMap.remove(watchers, id);
          watched.delete(id);
        }
        for (const [id, endpoint] of found) {
          if (watched.has(id)) continue;
          watched.set(id, endpoint);
          yield* FiberMap.run(watchers, id, watch(endpoint));
        }
      }
      yield* Effect.sleep("5 seconds");
    }),
  ).pipe(Effect.forkScoped);
  return online;
});
