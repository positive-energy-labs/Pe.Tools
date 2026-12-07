import {
  RevitBridge,
  type BridgeSessionView,
  type HostBridgeEvent,
} from "@pe/host-internal/bridge";
import {
  DispatchLimits,
  makeDispatcher,
  type SdkSessionTransport,
  type Session,
} from "@pe/host-internal/dispatch";
import {
  admittedRouteEntries,
  type DocumentKey,
  type OpenFence,
  type ReceiptProducer,
} from "@pe/agent-contracts";
import type { Lane } from "@pe/host-contracts/contracts";
import { catalogCommandContext } from "@pe/host-internal/catalog-command-context";
import { StepFailure } from "@pe/host-internal/command-executor";
import { linkedCatalog } from "@pe/mcps/product-catalog";
import { Effect, Layer, Option, PubSub, Ref } from "effect";
import { dispatchRefusal, recordNativeUncertainty, validateDispatch } from "./action-dispatch.ts";
import { nativeDispatchDeclaration } from "./command-registry.ts";
import { ActionJournalService } from "./receipt-services.ts";
import { attachSdkBridge } from "./sdk-bridge.ts";
import { SdkBridgeDiscovery } from "./sdk-bridge-discovery.ts";
import { SDK_OP_BODY_LIMIT } from "./sdk-bridge-transport.ts";

export { RevitProcessAlive } from "@pe/host-internal/dispatch";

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

const bridgeService = Effect.gen(function* () {
  // Queue facts go to this runtime's journal, which outlives the bridge (its Layer is built first, so
  // released last). The one bridge composed without a journal is `liveNativeRecipe` (native-read-root.ts),
  // which `builtin-inputs.ts` builds for recording before `host-program.ts` opens the journal; it only
  // reads, so a queue fact there is refused.
  const journal = Option.getOrUndefined(yield* Effect.serviceOption(ActionJournalService));
  const dispatchLimits = yield* DispatchLimits;
  const dispatcher = yield* makeDispatcher({
    nativeDispatchDeclaration,
    command: () => catalogCommandContext.getStore(),
    commandLeafRefusal,
    bridgeValidateDispatch: validateDispatch,
    bridgeDispatchRefusal: dispatchRefusal,
    recordBridgeQueue: (...args) =>
      journal
        ? journal.recordQueue(...args)
        : Promise.reject(Error("Receipt owner has not been initialized")),
  }).pipe(
    Effect.provideService(DispatchLimits, {
      ...dispatchLimits,
      itemBytes: SDK_OP_BODY_LIMIT,
    }),
  );
  const { sessions, attached } = dispatcher;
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

  const sdkOnline = yield* attachSdkBridge(dispatcher, emit);

  const viewSession = Effect.fnUntraced(function* (
    session: Session,
    transport: SdkSessionTransport,
  ) {
    return {
      connected: true,
      sessionId: session.sessionId,
      processId: session.processId,
      processStartUtcUnixMs: session.processStartUtcUnixMs,
      lane: transport.lane,
      sourceRoot: transport.sourceRoot,
      installedRoot: transport.installedRoot,
      serviceName: transport.serviceName,
      runtimeMatch: "verified",
      sdkSessionId: transport.sdkSessionId,
      buildStamp: transport.buildStamp,
      modal: sdkOnline.get(session.sessionId)?.modal ?? null,
      state: yield* Ref.get(session.state),
      ...(yield* dispatcher.retention(session)),
    } satisfies BridgeSessionView;
  });

  // Exact attachment lookup only; absence never selects a session.
  const snapshot = Effect.fnUntraced(function* (bridgeSessionId?: string) {
    const live = yield* attached(bridgeSessionId);
    return live && sdkOnline.has(live.session.sessionId)
      ? yield* viewSession(live.session, live.transport)
      : ({ connected: false } satisfies BridgeSessionView);
  });

  const list = Effect.gen(function* () {
    const views: BridgeSessionView[] = [];
    for (const session of (yield* Ref.get(sessions)).values()) {
      const transport = yield* Ref.get(session.transport);
      if (transport && sdkOnline.has(session.sessionId))
        views.push(yield* viewSession(session, transport));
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
    events,
    subscribe,
  };
});

export const RevitBridgeLive = Layer.effect(RevitBridge, bridgeService);

const noSdkSessions = Effect.succeed({
  sessions: [] as const,
  unreadable: new Set<string>(),
  complete: true,
});

/**
 * {@link RevitBridgeLive} with empty SDK discovery: every member it does not override gives the
 * live no-session answer (`NoRevitSession`, an empty list, `connected: false`). Its PubSub and
 * listeners close with the layer's scope. `overrides` replace members by name.
 */
export const RevitBridgeDetached = (overrides: Partial<RevitBridge["Service"]> = {}) =>
  Layer.effect(
    RevitBridge,
    Effect.gen(function* () {
      return { ...(yield* RevitBridge), ...overrides };
    }),
  ).pipe(
    Layer.provide(
      RevitBridgeLive.pipe(Layer.provide(Layer.succeed(SdkBridgeDiscovery, noSdkSessions))),
    ),
  );
