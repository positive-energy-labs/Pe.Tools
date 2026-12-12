import { randomUUID } from "node:crypto";
import { documentKeySchema, sameOpenFence } from "@pe/host-contracts/agent";
import {
  BridgeWireCodes,
  BridgeWireFields,
  BridgeWireRoutes,
} from "@pe/host-contracts/pe-revit-contract";
import { BridgeError, type HostBridgeEvent } from "@pe/host-internal/bridge";
import { StepFailure } from "@pe/host-internal/command-executor";
import {
  completeSdkOp,
  type makeDispatcher,
  type SdkSessionTransport,
  type Session,
} from "@pe/host-internal/dispatch";
import { Clock, Deferred, Effect, FiberMap, Option, Ref, Stream } from "effect";
import { z } from "zod";
import {
  dispatchRefusal,
  markDispatched,
  recordDecodedTerminal,
  recordNativeEnded,
  recordNativeReconciling,
  type BridgeLateOutcome,
} from "./action-dispatch.ts";
import {
  applySdkInventory,
  projectHomeCacheKey,
  rosterChange,
  rosterKeys,
  sdkInventoryState,
  type SdkInventory,
  type SdkInventoryDocument,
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
  type SdkOpFrame,
} from "./sdk-bridge-transport.ts";
import { recordRevitConnection } from "./update-startup.ts";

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
const projectHomeGetResult = z.object({ path: z.string().nullable() });
const projectHomeSetResult = z.object({ path: z.string() });

/** Attach discovered SDK HTTP/SSE bridges to the Host's SDK-native dispatcher. */
export const attachSdkBridge = Effect.fn("RevitBridge.attachSdkBridge")(function* (
  dispatcher: Effect.Success<ReturnType<typeof makeDispatcher>>,
  emit: (event: HostBridgeEvent) => Effect.Effect<void>,
) {
  const discover = yield* SdkBridgeDiscovery;
  const watchers = yield* FiberMap.make<string>();
  const online = new Map<string, SdkInventory>();
  const watched = new Map<string, SdkBridgeSession>();

  const watch = Effect.fn("RevitBridge.watchSdkSession")(function* (endpoint: SdkBridgeSession) {
    const { sessionId, processId, processStartUtcUnixMs, sdkSessionId } = endpoint;
    let inventory: SdkInventory | undefined;
    let session: Session | undefined;
    const ops = yield* FiberMap.make<string>();
    const homeReads = yield* FiberMap.make<string>();
    const inFlight = new Map<string, Deferred.Deferred<SdkOpAvailability>>();
    const projectHomes = new Map<string, string | null>();

    const publishProjectHome = Effect.fn("RevitBridge.publishProjectHome")(function* (
      incarnationId: string,
      openId: string,
      path: string | null,
    ) {
      if (
        !session ||
        inventory?.incarnationId !== incarnationId ||
        !inventory.documents.has(openId)
      )
        return;
      const cacheKey = projectHomeCacheKey(incarnationId, openId);
      if (projectHomes.get(cacheKey) === path) return;
      projectHomes.set(cacheKey, path);
      const before = yield* Ref.get(session.state);
      const now = yield* Clock.currentTimeMillis;
      const state = sdkInventoryState(inventory, endpoint.year, now, projectHomes);
      yield* Ref.set(session.state, state);
      yield* dispatcher.notifyFleetChange;
      yield* emit(rosterChange(sessionId, before, state));
    });

    const readProjectHome = Effect.fn("RevitBridge.readProjectHome")(function* (
      row: SdkInventoryDocument,
    ) {
      const body = JSON.stringify({
        requestId: randomUUID(),
        key: "project.home.get",
        body: {},
        target: { key: row.key, fence: row.fence },
      });
      const response = yield* Effect.result(
        sdkBridgeOp(endpoint, BridgeWireRoutes.OpRun, "POST", body),
      );
      if (response._tag !== "Success" || response.success.frame.verdict !== "ok") return;
      return projectHomeGetResult.safeParse(response.success.frame.result).data;
    });

    const scheduleProjectHomeRead = (row: SdkInventoryDocument, force = false) => {
      if (row.isFamily) return Effect.void;
      const cacheKey = projectHomeCacheKey(row.fence.incarnationId, row.openId);
      if (!force && projectHomes.has(cacheKey)) return Effect.void;
      return FiberMap.run(
        homeReads,
        cacheKey,
        Effect.gen(function* () {
          let result = yield* readProjectHome(row);
          if (!result) {
            yield* Effect.sleep("250 millis");
            const current = inventory?.documents.get(row.openId);
            if (!current || !sameOpenFence(current.fence, row.fence)) return;
            result = yield* readProjectHome(current);
          }
          if (result && (force || !projectHomes.has(cacheKey)))
            yield* publishProjectHome(row.fence.incarnationId, row.openId, result.path);
        }),
        { onlyIfMissing: !force },
      );
    };

    const transport: SdkSessionTransport = {
      lane: hostOwnership.lane,
      sourceRoot: hostOwnership.sourceRoot,
      installedRoot: hostOwnership.installedRoot,
      serviceName: hostOwnership.serviceName,
      sdkSessionId,
      get buildStamp() {
        return watched.get(sessionId)?.buildStamp ?? null;
      },
      // Stop Bug 1B + P-029 fix: immediately POST /op/:id/cancel without waiting on POST /op/run,
      // and if Revit answers unknown-request while the send is still in flight, wait for
      // availability and retry POST /op/:id/cancel once so a racing Stop is never silently lost.
      cancelOp: Effect.fn("RevitBridge.cancelSdkOp")(function* (id: string) {
        const postCancel = () =>
          Effect.result(
            sdkBridgeOp(endpoint, sdkOpPath(id) + BridgeWireRoutes.OpCancelSuffix, "POST"),
          );
        const toCancelResult = (reply: SdkOpFrame) => {
          const cancelled =
            reply.verdict === "cancelled" || reply.code === BridgeWireCodes.StillRunning;
          return {
            requestId: id,
            cancelled,
            message:
              reply.detail ??
              (cancelled
                ? "Revit accepted cancellation."
                : "The request is no longer cancellable."),
          };
        };

        const postingBefore = inFlight.get(id);
        const first = yield* postCancel();
        if (first._tag === "Failure" || first.success.frame.requestId !== id)
          return yield* Effect.fail(new BridgeError("Revit did not confirm cancellation", 503));
        const firstReply = first.success.frame;
        const unknownOnFirstTry =
          firstReply.verdict === "refused" && firstReply.code === BridgeWireCodes.UnknownRequest;
        const posting = postingBefore ?? inFlight.get(id);
        if (!unknownOnFirstTry || !posting) {
          return toCancelResult(firstReply);
        }

        const availability = yield* Deferred.await(posting).pipe(
          Effect.timeoutOption("10 seconds"),
        );
        if (Option.isSome(availability)) {
          if (availability.value === "not-sent") {
            return {
              requestId: id,
              cancelled: false,
              message: "The request did not reach Revit.",
            };
          }
          if (availability.value === "uncertain") {
            return yield* Effect.fail(new BridgeError("Revit did not confirm cancellation", 503));
          }
        }
        const retry = yield* postCancel();
        if (retry._tag === "Failure" || retry.success.frame.requestId !== id)
          return yield* Effect.fail(new BridgeError("Revit did not confirm cancellation", 503));
        return toCancelResult(retry.success.frame);
      }),
      sendOp: Effect.fn("RevitBridge.sendSdkOp")(function* (request, beforeWrite) {
        const live = session;
        if (!live) return;
        const { requestId, key: operationKey, body: payload, target, via } = request;
        if (!(yield* Ref.get(live.requests)).has(requestId) || inFlight.has(requestId)) return;
        const refuse = (message: string, status = 409) =>
          new BridgeError(message, status, { notDispatched: true });
        const fail = (error: BridgeError) =>
          completeSdkOp(live.requests, requestId, { kind: "failed", error });

        if (!online.has(sessionId)) {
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
          ...(via ? { [BridgeWireFields.Via]: via } : {}),
        });
        if (Buffer.byteLength(body) > SDK_OP_BODY_LIMIT) {
          yield* fail(refuse("Native dispatch exceeds the SDK's 16 MiB body limit", 413));
          return;
        }
        const invalid = beforeWrite?.();
        if (invalid) return yield* invalid;
        const available = yield* Deferred.make<SdkOpAvailability>();
        inFlight.set(requestId, available);
        let sent = false;
        yield* FiberMap.run(
          ops,
          requestId,
          Effect.gen(function* () {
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
            let targetMatched = !target;
            if (target && inventory) {
              for (const row of inventory.documents.values())
                if (row.key === target.key && sameOpenFence(row.fence, target.fence)) {
                  targetMatched = true;
                  break;
                }
            }
            if (!online.has(sessionId) || !targetMatched) {
              yield* fail(refuse("The SDK document inventory changed before dispatch"));
              return;
            }
            const stamp = yield* Effect.result(
              Effect.tryPromise({
                try: () => markDispatched(requestId, "bridge"),
                catch: (error) =>
                  error instanceof StepFailure && error.status === 499
                    ? refuse(error.message, 499)
                    : refuse("The action journal could not record native dispatch", 503),
              }),
            );
            if (stamp._tag === "Failure") {
              yield* fail(stamp.failure);
              return;
            }
            sent = true;
            let reconciling = false;
            const {
              frame: answer,
              terminal: receipt,
              wireEvidence,
            } = yield* followSdkOp(endpoint, requestId, operationKey, body, available, (frame) =>
              Effect.gen(function* () {
                reconciling = true;
                recordNativeReconciling(requestId);
                const message = frame.detail ?? "The SDK still owes the final native outcome";
                const observation = decodeSdkTerminal(frame);
                if (observation)
                  yield* Effect.tryPromise(() =>
                    recordDecodedTerminal(requestId, { transport: "bridge", ...observation }),
                  ).pipe(Effect.ignore);
                yield* completeSdkOp(live.requests, requestId, {
                  kind: "unsettled",
                  message,
                  code: frame.code ?? frame.verdict,
                });
              }),
            );
            if (isUnresolvedSdkFrame(answer)) {
              if (reconciling) return;
              yield* fail(
                new BridgeError(
                  answer.detail ?? "The SDK cannot recover the original native attempt",
                  409,
                  { nativeOutcome: answer.code, uncertainty: "lost-response" },
                ),
              );
              return;
            }
            const lateOutcome: BridgeLateOutcome | undefined =
              reconciling && receipt && wireEvidence
                ? answer.verdict === "ok"
                  ? { state: "succeeded", result: answer.result ?? null }
                  : answer.verdict === "cancelled"
                    ? {
                        state: "cancelled",
                        error: answer.detail ?? "Revit answered cancelled",
                        status: 499,
                        ...(sdkNotDispatched(answer) ? { notDispatched: true as const } : {}),
                      }
                    : {
                        state: "failed",
                        error: answer.detail ?? `Revit answered ${answer.verdict}`,
                        status: sdkFailureStatus(answer),
                        ...(answer.code ? { nativeOutcome: answer.code } : {}),
                        ...(sdkNotDispatched(answer) ? { notDispatched: true as const } : {}),
                      }
                : undefined;
            const recorded = yield* Effect.result(
              Effect.tryPromise({
                try: () =>
                  recordDecodedTerminal(requestId, {
                    transport: "bridge",
                    ...(receipt ?? { bridgeReply: "invalid-touched" }),
                    ...(wireEvidence ? { wireEvidence } : {}),
                    ...(lateOutcome ? { outcome: lateOutcome } : {}),
                  }),
                catch: () =>
                  new BridgeError("The action journal could not record the SDK result", 503, {
                    uncertainty: "lost-response",
                  }),
              }),
            );
            if (operationKey === "scripting.execute" && target) {
              const current = inventory?.documents.get(target.fence.openId);
              if (current && current.fence.incarnationId === target.fence.incarnationId)
                yield* scheduleProjectHomeRead(current, true);
            }
            if (reconciling) {
              yield* dispatcher.settleTerminal(
                live,
                requestId,
                answer.verdict === "cancelled"
                  ? "Cancelled"
                  : answer.verdict === "ok"
                    ? "Succeeded"
                    : "Failed",
              );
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
              if (operationKey === "project.home.set" && target) {
                const updated = projectHomeSetResult.safeParse(answer.result);
                if (updated.success)
                  yield* publishProjectHome(
                    target.fence.incarnationId,
                    target.fence.openId,
                    updated.data.path,
                  );
              }
              yield* completeSdkOp(live.requests, requestId, {
                kind: "ok",
                value: answer.result,
                ranOn: target,
              });
            } else {
              const notDispatched = sdkNotDispatched(answer);
              yield* fail(
                new BridgeError(
                  answer.detail ?? `Revit answered ${answer.verdict}`,
                  sdkFailureStatus(answer),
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
                    inFlight.delete(requestId);
                    recordNativeEnded(requestId);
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
              if (event === "snapshot" && inventory?.incarnationId !== data.incarnationId) {
                projectHomes.clear();
              } else {
                for (const removedId of data.removedOpenIds ?? []) {
                  projectHomes.delete(projectHomeCacheKey(data.incarnationId, removedId));
                }
              }
              inventory = applySdkInventory(inventory, event, data);
              const state = sdkInventoryState(inventory, endpoint.year, now, projectHomes);
              if (session) yield* Ref.set(session.state, state);
              else
                session = yield* dispatcher.register({
                  sessionId,
                  processId,
                  processStartUtcUnixMs,
                  transport,
                  state,
                });
              yield* connected();
              online.set(sessionId, inventory);
              yield* dispatcher.notifyFleetChange;
              if (before) yield* emit(rosterChange(sessionId, before, state));
              if (event === "snapshot" || event === "Opened" || event === "RosterChanged") {
                for (const row of data.documents) yield* scheduleProjectHomeRead(row);
              }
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
          ) {
            watched.set(id, next);
            continue;
          }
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
