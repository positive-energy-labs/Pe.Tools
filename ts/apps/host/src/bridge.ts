import { nativeDispatchDeclaration } from "./command-registry.ts";
import {
  makeDispatcher,
  completeBridgeRequest,
  type Connection,
  type Session,
} from "@pe/host-internal/dispatch";
export { RevitProcessAlive, CANCEL_OPERATION_KEY } from "@pe/host-internal/dispatch";
import {
  BridgeError,
  RevitBridge,
  type BridgeSessionView,
  type HostBridgeEvent,
} from "@pe/host-internal/bridge";
import type { BridgeStateSnapshot } from "@pe/host-contracts/contracts";

import {
  admittedRouteEntries,
  addressSchema,
  documentKeySchema,
  sameOpenFence,
  type DocumentKey,
} from "@pe/agent-contracts";
import { linkedCatalog } from "@pe/mcps/product-catalog";
import { catalogCommandContext } from "@pe/host-internal/catalog-command-context";
import { StepFailure } from "@pe/host-internal/command-executor";
import { Deferred, Effect, Layer, Option, PubSub, Ref, Schema } from "effect";
import type { HttpServerRequest } from "effect/http";
import { Socket } from "effect/socket";
import { HttpServerResponse as Response } from "effect/http";
import {
  dispatchRefusal,
  markDispatched,
  validateDispatch,
  recordNativeProgress,
  recordNativeTerminal,
  recordNativeUncertainty,
  PROGRESS_EVENT,
} from "./action-dispatch.ts";
import { ActionJournalService } from "./receipt-services.ts";
import { receiptProducerSchema, type OpenFence, type ReceiptProducer } from "@pe/agent-contracts";
import { runtimeOwnerRejection } from "@pe/host-contracts/service-identity";
import { hostOwnership, hostRevitState } from "./host-ownership.ts";
import { recordRevitConnection } from "./update-startup.ts";
import { runPeRevitCli } from "./session-route.ts";
import { sessionListArgv } from "@pe/host-contracts/pe-revit-contract";
import { nativeProcessSchema } from "@pe/agent-contracts";
import { z } from "zod";
/** Decode native inventory once: detached PathName values are labels, not file addresses. */
export const decodeInventoryState = (state: BridgeStateSnapshot): BridgeStateSnapshot => ({
  ...state,
  openDocuments: state.openDocuments.map((document) => ({
    ...document,
    address: addressSchema.safeParse(document.address).data ?? null,
  })),
});
import {
  BRIDGE_CONTRACT_VERSION,
  HOST_CONTRACT_VERSION,
  computeBridgeSessionId,
  bridgeFrameSchema,
  type BridgeFrame,
  type BridgeRegistrationRequest,
  type Lane,
} from "@pe/host-contracts/contracts";

/** Provenance grants only the Internal leaves its owner declares in the catalog. */
export function commandLeafRefusal(
  operationKey: string,
  command: string | undefined,
): string | null {
  const leaf = linkedCatalog().entries.get(operationKey);
  if (!leaf?.internal) return null;
  if (
    command &&
    [...admittedRouteEntries.values()].some(
      (registration) =>
        registration.available() && registration.entries[command]?.native?.includes(operationKey),
    )
  )
    return null;
  const owner =
    command &&
    linkedCatalog().entries.get(command.startsWith("route:") ? command : `command:${command}`);
  return owner &&
    owner.uses.some((use) => (typeof use === "string" ? use : use.key) === operationKey)
    ? null
    : `Command '${command ?? "(none)"}' does not declare Internal leaf '${operationKey}'`;
}

const rosterKeys = (state: Pick<BridgeStateSnapshot, "openDocuments">) =>
  state.openDocuments.flatMap((row) => documentKeySchema.safeParse(row.key).data ?? []);
function removedLifetimes(from: BridgeStateSnapshot, to: BridgeStateSnapshot) {
  return rosterKeys({
    openDocuments: from.openDocuments.filter(
      (before) =>
        !to.openDocuments.some(
          (after) =>
            after.key === before.key &&
            after.openId === before.openId &&
            (before.fence && after.fence
              ? sameOpenFence(before.fence, after.fence)
              : before.fence == null && after.fence == null),
        ),
    ),
  });
}

function rosterChange(sessionId: string, before: BridgeStateSnapshot, after: BridgeStateSnapshot) {
  return {
    sessionId,
    kind: "state-sync",
    documents: rosterKeys(after),
    closedDocuments: removedLifetimes(before, after),
    openedDocuments: removedLifetimes(after, before),
    changedDocuments: rosterKeys({
      openDocuments: after.openDocuments.filter((next) =>
        before.openDocuments.some(
          (previous) =>
            previous.key === next.key &&
            (previous.projectHome !== next.projectHome || previous.isActive !== next.isActive),
        ),
      ),
    }),
    docTitle: after.activeDocumentTitle ?? null,
    ...(before.activeDocumentKey !== after.activeDocumentKey
      ? { docChanged: true, prevDocTitle: before.activeDocumentTitle ?? null }
      : {}),
  } satisfies HostBridgeEvent;
}

/**
 * An unreadable list means any document of the session may have changed.
 */
function changedDocuments(payloadJson: string | null | undefined) {
  try {
    return (
      documentKeySchema
        .array()
        .transform((keys) => ({ changedDocuments: keys }))
        .safeParse(JSON.parse(payloadJson ?? "{}")?.changedDocumentKeys).data ?? {}
    );
  } catch {
    return {};
  }
}

/** Read door: native dispatch refuses document writes without an act. */
export function readBridge<A = unknown>(
  bridge: RevitBridge["Service"],
  target: { session?: string; key: DocumentKey | null; fence?: OpenFence },
  key: string,
  input: unknown,
  requestId?: string,
) {
  return bridge
    .invoke(
      key,
      input,
      target.key && target.fence ? { key: target.key, fence: target.fence } : null,
      target.session,
      target.key ? { kind: "key", key: target.key, session: target.session } : { kind: "none" },
      requestId,
    )
    .pipe(
      Effect.map(({ value }) => value as A),
      Effect.mapError((error) => {
        switch (error._tag) {
          case "BridgeError":
            return new StepFailure(
              error.message,
              error.statusCode,
              error.outcome,
              error.evidence.result,
              {
                nativeOutcome: error.nativeCode,
                issues: error.evidence.issues ? [...error.evidence.issues] : undefined,
              },
            );
          case "NoRevitSession":
            return new StepFailure(error.message, 503, "refused");
          default:
            return error;
        }
      }),
    );
}

export type NativeReceiptProducer = {
  readonly fact: ReceiptProducer;
  readonly connection: Readonly<{
    sessionId: string;
    processId: number;
    processStartUtcUnixMs: number | null;
    lane: Lane | null;
    buildStamp: string | null;
  }>;
};
const receiptProducers = new Set<(producer: NativeReceiptProducer) => void>();
/** Host-only intake. The export owner validates emitter metadata and supplies opaque identity. */
export function subscribeReceiptProducers(
  consume: (producer: NativeReceiptProducer) => void,
): () => void {
  receiptProducers.add(consume);
  return () => {
    receiptProducers.delete(consume);
  };
}

/** Backpressure cap for transient world notifications; current state remains query-owned. */
const EVENT_STREAM_CAPACITY = 500;

function getBridgeRegistrationRejection(registration: BridgeRegistrationRequest) {
  if (
    !Number.isInteger(registration.processId) ||
    registration.processId <= 0 ||
    !Number.isFinite(registration.processStartUtcUnixMs) ||
    (registration.processStartUtcUnixMs ?? 0) <= 0
  )
    return "Bridge registration requires a verified process incarnation.";
  if (registration.contractVersion !== BRIDGE_CONTRACT_VERSION)
    return `Unsupported bridge contract version '${registration.contractVersion}'. Expected '${BRIDGE_CONTRACT_VERSION}'.`;
  if (registration.hostContractVersion !== HOST_CONTRACT_VERSION)
    return `Unsupported Host contract version '${registration.hostContractVersion ?? "<missing>"}'. Expected '${HOST_CONTRACT_VERSION}'.`;
  return runtimeOwnerRejection(hostOwnership, registration);
}

/** Accepts only Host/UI lanes; lane-less sessions remain targetable by process identity. */
const LANES: readonly Lane[] = ["dev", "installed"];

function normalizeSessionLane(lane: string | null | undefined): Lane | null {
  const normalized = lane?.trim().toLowerCase();
  return LANES.find((known) => known === normalized) ?? null;
}

const decodeFrame = Effect.fnUntraced(function* (raw: string) {
  const value = yield* Effect.try({
    try: () => JSON.parse(raw) as unknown,
    catch: (error) => error,
  });
  return yield* Schema.decodeUnknownEffect(bridgeFrameSchema)(value);
});

const encodeFrame = Effect.fnUntraced(function* (frame: BridgeFrame) {
  return yield* Effect.try({
    try: () => JSON.stringify(frame),
    catch: (error) => error,
  });
});

const homeSessionCensus = z.object({
  exitCode: z.literal(0),
  diagnostics: z.tuple([]),
  result: z.object({
    sessions: z.tuple([
      z.object({
        id: z.string(),
        case: z.string(),
        process: nativeProcessSchema.optional(),
        attempt: z
          .object({ attempt: z.string(), process: nativeProcessSchema.optional() })
          .optional(),
      }),
    ]),
    unreadableReceipts: z.tuple([]),
    processReadErrors: z.tuple([]),
  }),
});

const admitHomeRegistration = Effect.fn("RevitBridge.admitHomeRegistration")(function* (
  registration: BridgeRegistrationRequest,
) {
  if (hostRevitState.kind !== "isolated") return true;
  const id = registration.sdkSessionId;
  if (!id) return false;
  const outcome = yield* Effect.result(
    runPeRevitCli(sessionListArgv({ id })).pipe(
      Effect.flatMap((stdout) => Effect.try(() => homeSessionCensus.parse(JSON.parse(stdout)))),
      Effect.timeout("5 seconds"),
    ),
  );
  if (outcome._tag === "Failure") return false;
  const [row] = outcome.success.result.sessions;
  const process =
    row.case === "controlled-active"
      ? row.process
      : row.case === "controlled-pending" && row.attempt?.attempt === "launched"
        ? row.attempt.process
        : undefined;
  return (
    row.id === id &&
    process?.pid === registration.processId &&
    Date.parse(process.processStartUtc) === registration.processStartUtcUnixMs
  );
});

type RegistrationAdmission = (registration: BridgeRegistrationRequest) => Effect.Effect<boolean>;
const bridgeService = (admitRegistration: RegistrationAdmission) =>
  Effect.gen(function* () {
    // Queue facts go to this runtime's journal, which outlives the bridge (its Layer is built first, so
    // released last). The one bridge composed without a journal is `liveNativeRecipe` (native-read-root.ts),
    // which `builtin-inputs.ts` builds for recording before `host-program.ts` opens the journal; it only
    // reads, so a queue fact there is refused.
    const journal = Option.getOrUndefined(yield* Effect.serviceOption(ActionJournalService));
    // Session workers are forked here, so closing the host closes every line (see `serve`).
    const dispatcher = yield* makeDispatcher({
      nativeDispatchDeclaration,
      command: () => catalogCommandContext.getStore(),
      commandLeafRefusal,
      bridgeValidateDispatch: validateDispatch,
      bridgeDispatchRefusal: dispatchRefusal,
      markBridgeDispatched: (id) => markDispatched(id, "bridge"),
      recordBridgeQueue: (...args) =>
        journal
          ? journal.recordQueue(...args)
          : Promise.reject(Error("Receipt owner has not been initialized")),
    });
    const { sessions, attached, settleLoss, endIncarnation, settleTerminal } = dispatcher;
    const invoke = (...args: Parameters<typeof dispatcher.invoke>) =>
      dispatcher.invoke(...args).pipe(
        Effect.tapError((error) => {
          const id = args[5];
          const reason = error._tag === "BridgeError" ? error.evidence.uncertainty : undefined;
          return id && reason
            ? Effect.promise(() => recordNativeUncertainty(id, reason))
            : Effect.void;
        }),
      );

    const lastRegistrationRefusal = yield* Ref.make<string | null>(null);
    // Retained bridge state: the last epoch issued per session id. A socket drop clears the
    // session's connection to null, so the next epoch must never be derived from that nullable
    // connection (it would reset to 0: an ABA). This counter survives every drop and session
    // retirement for the life of the bridge, so attachments of one incarnation only increase.
    const attachmentEpochs = yield* Ref.make(new Map<string, number>());
    const events = yield* Effect.acquireRelease(
      PubSub.sliding<HostBridgeEvent>(EVENT_STREAM_CAPACITY),
      PubSub.shutdown,
    );
    const listeners = new Set<(event: HostBridgeEvent) => void>();
    // Subscriptions die with the bridge scope, not with the process.
    yield* Effect.addFinalizer(() => Effect.sync(() => listeners.clear()));
    const subscribe = (listener: (event: HostBridgeEvent) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    };
    const emit = (event: HostBridgeEvent) =>
      Effect.sync(() => {
        for (const listener of listeners) listener(event);
      }).pipe(Effect.andThen(PubSub.publish(events, event)), Effect.asVoid);

    const viewSession = Effect.fnUntraced(function* (session: Session, connection: Connection) {
      return {
        connected: true,
        sessionId: session.sessionId,
        processId: session.processId,
        processStartUtcUnixMs: session.processStartUtcUnixMs,
        lane: connection.lane,
        sourceRoot: connection.sourceRoot,
        installedRoot: connection.installedRoot,
        serviceName: connection.serviceName,
        runtimeMatch: "verified",
        sdkSessionId: connection.sdkSessionId,
        buildStamp: connection.buildStamp,
        state: yield* Ref.get(session.state),
        ...(yield* dispatcher.retention(session)),
      } satisfies BridgeSessionView;
    });

    // Socket-close cleanup. Only the connection still current for its session acts: an old
    // socket closing after a reconnect of the same process is harmless. A loss while Revit owns a
    // dispatched request is uncertain (native work may still run): the session stays, holding its
    // slot, until the answer arrives on a new socket or the process is observed dead.
    const cleanupConnection = Effect.fnUntraced(function* (
      session: Session,
      connection: Connection,
    ) {
      const lost = yield* Ref.modify(session.connection, (current) =>
        current === connection ? ([true, null] as const) : ([false, current] as const),
      );
      if (!lost) return;
      yield* dispatcher.notifyFleetChange;
      for (const request of (yield* Ref.get(session.requests)).values())
        if (request.phase === "dispatched" && !(yield* Deferred.isDone(request.reply)))
          yield* Effect.promise(() => recordNativeUncertainty(request.requestId, "lost-response"));
      yield* emit({
        sessionId: session.sessionId,
        kind: "disconnected",
        docTitle: (yield* Ref.get(session.state)).activeDocumentTitle ?? null,
        documents: rosterKeys(yield* Ref.get(session.state)),
      });
      yield* settleLoss(session);
    });

    const handleConnectionScoped = Effect.fnUntraced(function* (
      req: HttpServerRequest.HttpServerRequest,
    ) {
      const socket = yield* Effect.orDie(req.upgrade);
      const write = yield* socket.writer;
      function send(frame: BridgeFrame): Effect.Effect<void>;
      function send(
        frame: BridgeFrame,
        beforeWrite?: () => BridgeError | undefined,
      ): Effect.Effect<void, BridgeError>;
      function send(frame: BridgeFrame, beforeWrite?: () => BridgeError | undefined) {
        return Effect.flatMap(Effect.orDie(encodeFrame(frame)), (encoded) =>
          Effect.suspend(() => {
            const refusal = beforeWrite?.();
            return refusal ? Effect.fail(refusal) : Effect.orDie(write.write(encoded));
          }),
        );
      }
      // This socket's attachment: the session it serves and the connection it is.
      let session: Session | null = null;
      let connection: Connection | null = null;
      /** Frames from a socket a reconnect replaced still answer requests, but never steer state. */
      const current = Effect.suspend(() =>
        session
          ? Effect.map(Ref.get(session.connection), (live) => live === connection)
          : Effect.succeed(false),
      );

      const onFrame = Effect.fnUntraced(function* (raw: string) {
        const decoded = yield* Effect.result(decodeFrame(raw));
        if (decoded._tag === "Failure") {
          yield* Effect.logWarning("invalid bridge frame");
          return;
        }
        const frame = decoded.success;
        switch (frame.kind) {
          case "Registration": {
            if (!frame.registration) {
              yield* Effect.logWarning("bridge Registration frame missing registration");
              return;
            }
            const rejection = getBridgeRegistrationRejection(frame.registration);
            if (rejection) {
              yield* Ref.set(lastRegistrationRefusal, rejection.slice(0, 512));
              yield* send({
                kind: "RegistrationAck",
                registrationAck: {
                  accepted: false,
                  errorMessage: rejection,
                },
              });
              return;
            }
            if (!(yield* admitRegistration(frame.registration))) {
              const reason = "The bridge session is outside this home's SDK census.";
              yield* Ref.set(lastRegistrationRefusal, reason);
              return yield* Effect.fail(reason);
            }
            // Registration admitted a valid process incarnation before assigning its broker id.
            const registration = {
              ...frame.registration,
              state: decodeInventoryState(frame.registration.state),
            };
            const sessionId = (yield* Effect.promise(() => computeBridgeSessionId(registration)))!;
            // inFlight is captured from one process handle. Evidence tagged with another
            // incarnation than the registration's cannot vouch for this session's old jobs.
            const inFlight = registration.inFlight ?? null;
            const vouched =
              !inFlight ||
              (inFlight.processId === registration.processId &&
                inFlight.processStartUtcUnixMs === registration.processStartUtcUnixMs);
            // A registration proves which incarnation of its pid is alive. Every other session for
            // that pid, and this id's own session when unvouched, is dead: its jobs settle unknown.
            for (const other of (yield* Ref.get(sessions)).values())
              if (
                other.processId === registration.processId &&
                (other.sessionId !== sessionId || !vouched)
              )
                yield* endIncarnation(other);
            const previous = (yield* Ref.get(sessions)).get(sessionId);
            const epoch = yield* Ref.modify(attachmentEpochs, (issued) => {
              const next = (issued.get(sessionId) ?? -1) + 1;
              const updated = new Map(issued);
              updated.set(sessionId, next);
              return [next, updated] as const;
            });
            const attachment: Connection = {
              epoch,
              send,
              lane: normalizeSessionLane(registration.lane),
              sourceRoot: registration.sourceRoot ?? null,
              installedRoot: registration.installedRoot ?? null,
              serviceName: registration.serviceName!,
              sdkSessionId: registration.sdkSessionId ?? null,
              buildStamp: registration.buildStamp ?? null,
            };
            let replacementRosterChange: ReturnType<typeof rosterChange> | undefined;
            if (previous) {
              // Reconnect of the SAME process: the session, its line and its occupied slot carry
              // over; only the transport is replaced. The old socket's close is then harmless.
              yield* Effect.logInfo(
                `bridge session ${sessionId} re-registered (pid ${registration.processId}); epoch ${attachment.epoch} replaces the previous connection`,
              );
              const priorState = yield* Ref.modify(previous.state, (state) => [
                state,
                registration.state,
              ]);
              replacementRosterChange = rosterChange(sessionId, priorState, registration.state);
              yield* Ref.set(previous.connection, attachment);
              session = previous;
            } else {
              const registered = yield* dispatcher.register({
                sessionId,
                processId: registration.processId,
                processStartUtcUnixMs: registration.processStartUtcUnixMs ?? null,
                connection: attachment,
                state: registration.state,
              });
              session = registered;
            }
            connection = attachment;
            yield* dispatcher.notifyFleetChange;
            yield* Ref.set(lastRegistrationRefusal, null);
            yield* send({
              kind: "RegistrationAck",
              registrationAck: { accepted: true, sessionId },
            });
            recordRevitConnection(attachment.sdkSessionId);
            yield* emit({
              sessionId,
              kind: "connected",
              docTitle: registration.state.activeDocumentTitle ?? null,
              documents: rosterKeys(yield* Ref.get(session.state)),
            });
            // Any change the shared comparison sees, including a new active document; an identical roster is only `connected`.
            if (
              replacementRosterChange &&
              (replacementRosterChange.closedDocuments.length ||
                replacementRosterChange.openedDocuments.length ||
                replacementRosterChange.docChanged)
            )
              yield* emit(replacementRosterChange);
            // Re-adoption: a request inFlight lists is still held, because the carried-over session
            // keeps it dispatched and its worker reconciling. Only replayed terminals act here.
            for (const terminal of inFlight?.terminals ?? []) {
              if (
                (yield* Ref.get(session.requests)).get(terminal.requestId)?.phase === "dispatched"
              )
                yield* Effect.promise(() =>
                  recordNativeTerminal(terminal.requestId, terminal.touched),
                );
              yield* settleTerminal(session, terminal);
            }
            return;
          }
          case "Terminal": {
            if (!frame.terminal) {
              yield* Effect.logWarning("bridge Terminal frame missing terminal");
              return;
            }
            // Like a Response, it is matched by request id from any socket of the session.
            if (session) {
              const terminal = frame.terminal;
              if (
                (yield* Ref.get(session.requests)).get(terminal.requestId)?.phase === "dispatched"
              )
                yield* Effect.promise(() =>
                  recordNativeTerminal(terminal.requestId, terminal.touched),
                );
              yield* settleTerminal(session, terminal);
            }
            return;
          }
          case "StateSync":
            if (!frame.stateSync) {
              yield* Effect.logWarning("bridge StateSync frame missing stateSync");
              return;
            }
            if (session && (yield* current)) {
              const prevState = yield* Ref.get(session.state);
              const nextState = decodeInventoryState(frame.stateSync.state);
              yield* Ref.set(session.state, nextState);
              yield* dispatcher.notifyFleetChange;
              yield* emit(rosterChange(session.sessionId, prevState, nextState));
            }
            return;
          case "Response": {
            if (!frame.response) {
              yield* Effect.logWarning("bridge Response frame missing response");
              return;
            }
            // Matched by request id from any socket of the session: a late answer from a replaced
            // socket settles its request instead of being dropped as unknown.
            if (session && connection) {
              const response = frame.response;
              if (
                (yield* Ref.get(session.requests)).get(response.requestId)?.phase === "dispatched"
              )
                yield* Effect.promise(() =>
                  recordNativeTerminal(response.requestId, response.touched, response.evidenceJson),
                );
              yield* completeBridgeRequest(session.requests, frame.response, connection.epoch);
            }
            return;
          }
          case "Event": {
            if (!frame.event) {
              yield* Effect.logWarning("bridge Event frame missing event");
              return;
            }
            if (frame.event.eventName.endsWith(PROGRESS_EVENT)) {
              const { eventName } = frame.event;
              if (!session || !(yield* current)) return;
              const payload = frame.event.payloadJson;
              const requests = yield* Ref.get(session.requests);
              yield* Effect.tryPromise({
                try: () => recordNativeProgress(eventName, payload, (id) => requests.get(id)),
                catch: (cause) => Error("Could not record native progress", { cause }),
              }).pipe(Effect.ignore({ log: true }));
              return;
            }
            // This is producer evidence, never a browser event, including when malformed.
            if (frame.event.eventName === "receipt.producer") {
              if (
                !session ||
                !connection ||
                (yield* Ref.get(sessions)).get(session.sessionId) !== session
              )
                return;
              const raw = frame.event.payloadJson;
              try {
                if (!raw || raw.length > 256 * 1024) throw Error("Invalid producer size");
                const fact = receiptProducerSchema.parse(JSON.parse(raw));
                const emitter = {
                  sessionId: session.sessionId,
                  processId: session.processId,
                  processStartUtcUnixMs: session.processStartUtcUnixMs,
                  lane: connection.lane,
                  buildStamp: connection.buildStamp,
                };
                for (const consume of receiptProducers) {
                  try {
                    consume({ fact: structuredClone(fact), connection: { ...emitter } });
                  } catch {
                    yield* Effect.logWarning("Native receipt subscriber failed");
                  }
                }
              } catch {
                yield* Effect.logWarning("Native receipt producer envelope refused");
              }
              return;
            }
            yield* Effect.log(`bridge event: ${frame.event.eventName}`);
            if (session && (yield* current))
              yield* emit({
                sessionId: session.sessionId,
                kind: "event",
                eventName: frame.event.eventName,
                payloadJson: frame.event.payloadJson,
                documents: rosterKeys(yield* Ref.get(session.state)),
                ...(frame.event.eventName === "document-changed"
                  ? changedDocuments(frame.event.payloadJson)
                  : {}),
              });
            return;
          }
          default:
            return;
        }
      });

      // 4.0.2 has no Socket.runString: pull string batches and run each frame in order.
      yield* Effect.flatMap(Socket.readerString(socket), (pullFrames) =>
        Effect.forever(
          Effect.flatMap(pullFrames, (frames) =>
            Effect.forEach(frames, onFrame, { discard: true }),
          ),
        ),
      ).pipe(
        Effect.ensuring(
          Effect.suspend(() =>
            session && connection ? cleanupConnection(session, connection) : Effect.void,
          ),
        ),
        Effect.ignore({ log: true }), // log socket closes
      );
      return Response.empty();
    });

    const handleConnection = Effect.fnUntraced(function* (
      req: HttpServerRequest.HttpServerRequest,
    ) {
      return yield* Effect.scoped(handleConnectionScoped(req));
    });

    // Exact attachment lookup only; absence never selects a socket.
    const snapshot = Effect.fnUntraced(function* (bridgeSessionId?: string) {
      const live = yield* attached(bridgeSessionId);
      return live
        ? yield* viewSession(live.session, live.connection)
        : ({ connected: false } satisfies BridgeSessionView);
    });

    const list = Effect.gen(function* () {
      const views: BridgeSessionView[] = [];
      for (const session of (yield* Ref.get(sessions)).values()) {
        const connection = yield* Ref.get(session.connection);
        if (connection) views.push(yield* viewSession(session, connection));
      }
      return views;
    });

    return {
      invoke,
      invokeHandle: dispatcher.invokeHandle,
      bindShellDispatch: dispatcher.bindShellDispatch,
      observeHolder: dispatcher.observeHolder,
      documentAddress: dispatcher.documentAddress,
      cancelQueued: dispatcher.cancelQueued,
      snapshot,
      list,
      handleConnection,
      events,
      subscribe,
      lastRegistrationRefusal: Ref.get(lastRegistrationRefusal),
    };
  });

export const makeRevitBridge = (admitRegistration: RegistrationAdmission) =>
  Layer.effect(RevitBridge, bridgeService(admitRegistration));
export const RevitBridgeLive = makeRevitBridge(admitHomeRegistration);

/**
 * {@link RevitBridgeLive} with no socket attached: every member it does not override gives the live
 * no-session answer (`NoRevitSession`, an empty list, `connected: false`). Its PubSub and listeners
 * close with the layer's scope. `overrides` replace members by name.
 */
export const RevitBridgeDetached = (overrides: Partial<RevitBridge["Service"]> = {}) =>
  Layer.effect(
    RevitBridge,
    Effect.gen(function* () {
      return { ...(yield* RevitBridge), ...overrides };
    }),
  ).pipe(Layer.provide(RevitBridgeLive));
