import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/host-contracts/tests/agent/document-fixture.ts";
import { computeBridgeSessionId, type BridgeStateSnapshot } from "@pe/host-contracts/contracts";
import {
  RevitBridge,
  type BridgeSessionView,
  type HostBridgeEvent,
} from "@pe/host-internal/bridge";
import { catalogCommandContext } from "@pe/host-internal/catalog-command-context";
import {
  completeSdkOp,
  makeDispatcher,
  type SdkCancelResult,
  type SdkOpOutcome,
  type SdkOpRequest,
  type SdkSessionTransport,
  type Session,
} from "@pe/host-internal/dispatch";
import { Context, Effect, Layer, Option, PubSub, Queue, Ref } from "effect";
import {
  dispatchRefusal,
  markDispatched,
  recordNativeUncertainty,
  validateDispatch,
} from "../src/action-dispatch.ts";
import { commandLeafRefusal } from "../src/bridge.ts";
import { rosterChange, rosterKeys } from "../src/bridge-inventory.ts";
import { nativeDispatchDeclaration } from "../src/command-registry.ts";
import { hostOwnership } from "../src/host-ownership.ts";
import { ActionJournalService } from "../src/receipt-services.ts";
import { selectedAct } from "./effect-test.ts";

export type TestSdkSessionHandle = {
  readonly bridge: RevitBridge["Service"];
  readonly session: Session;
  readonly sessionId: string;
  readonly target: {
    readonly session: string;
    readonly key: typeof selectedAct.key;
    readonly fence: typeof selectedAct.fence;
  };
  readonly openDocuments: BridgeStateSnapshot["openDocuments"];
  readonly outgoing: Queue.Queue<SdkOpRequest>;
  readonly cancels: Queue.Queue<string>;
  readonly complete: (requestId: string, outcome: SdkOpOutcome) => Effect.Effect<boolean>;
  readonly updateState: (next: BridgeStateSnapshot) => Effect.Effect<void>;
  readonly emit: (event: HostBridgeEvent) => Effect.Effect<void>;
  readonly disconnect: Effect.Effect<void>;
  readonly reconnect: Effect.Effect<void>;
  readonly end: Effect.Effect<void>;
};

export type TestSdkBridgeControl = {
  readonly attach: (options?: {
    readonly processId?: number;
    readonly processStartUtcUnixMs?: number;
    readonly sdkSessionId?: string | null;
    readonly state?: Partial<BridgeStateSnapshot>;
    readonly onCancel?: (requestId: string) => Effect.Effect<SdkCancelResult>;
  }) => Effect.Effect<TestSdkSessionHandle>;
};

export class TestSdkBridge extends Context.Service<TestSdkBridge, TestSdkBridgeControl>()(
  "TestSdkBridge",
) {}

const buildOpenDocuments = (state: Partial<BridgeStateSnapshot>) =>
  (
    state.openDocuments ?? [
      {
        openId: "selected-open",
        key: fixtureDocumentKey("C:/model.rvt"),
        fence: fixtureFence({ openId: "selected-open" }),
        title: "Selected",
        address: "C:/model.rvt",
        isActive: false,
        isFamilyDocument: false,
        projectHome: null,
      },
      {
        openId: "other-open",
        key: fixtureDocumentKey("C:/other.rvt"),
        fence: fixtureFence({ openId: "other-open" }),
        title: "Active",
        address: "C:/other.rvt",
        isActive: true,
        isFamilyDocument: false,
        projectHome: null,
      },
    ]
  ).map((document) => ({
    ...document,
    key: document.key ?? fixtureDocumentKey(document.address ?? document.title),
    fence: document.fence ?? fixtureFence(document),
  }));

/** In-memory SDK-native RevitBridge fixture: exercises the real production dispatcher without WebSockets. */
export const TestSdkBridgeLive = Layer.effectContext(
  Effect.gen(function* () {
    const journal = Option.getOrUndefined(yield* Effect.serviceOption(ActionJournalService));
    const dispatcher = yield* makeDispatcher({
      nativeDispatchDeclaration,
      command: () => catalogCommandContext.getStore(),
      commandLeafRefusal,
      bridgeValidateDispatch: validateDispatch,
      bridgeDispatchRefusal: dispatchRefusal,
      recordBridgeQueue: (...args) => (journal ? journal.recordQueue(...args) : Promise.resolve()),
    });
    const events = yield* Effect.acquireRelease(
      PubSub.sliding<HostBridgeEvent>(500),
      PubSub.shutdown,
    );
    const listeners = new Set<(event: HostBridgeEvent) => void>();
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
        modal: null,
        state: yield* Ref.get(session.state),
        ...(yield* dispatcher.retention(session)),
      } satisfies BridgeSessionView;
    });

    const bridge: RevitBridge["Service"] = {
      invoke,
      invokeHandle: dispatcher.invokeHandle,
      bindShellDispatch: dispatcher.bindShellDispatch,
      observeHolder: dispatcher.observeHolder,
      documentAddress: dispatcher.documentAddress,
      cancelQueued: dispatcher.cancelQueued,
      snapshot: Effect.fnUntraced(function* (bridgeSessionId?: string) {
        const live = yield* dispatcher.attached(bridgeSessionId);
        return live
          ? yield* viewSession(live.session, live.transport)
          : ({ connected: false } satisfies BridgeSessionView);
      }),
      list: Effect.gen(function* () {
        const views: BridgeSessionView[] = [];
        for (const session of (yield* Ref.get(dispatcher.sessions)).values()) {
          const transport = yield* Ref.get(session.transport);
          if (transport) views.push(yield* viewSession(session, transport));
        }
        return views;
      }),
      events,
      subscribe,
    };

    const control: TestSdkBridgeControl = {
      attach: Effect.fn("TestSdkBridge.attach")(function* (options = {}) {
        const processId = options.processId ?? 42;
        const processStartUtcUnixMs = options.processStartUtcUnixMs ?? 1000;
        const sessionId = (yield* Effect.promise(() =>
          computeBridgeSessionId({ processId, processStartUtcUnixMs }),
        ))!;
        const outgoing = yield* Queue.unbounded<SdkOpRequest>();
        const cancels = yield* Queue.unbounded<string>();
        const openDocuments = buildOpenDocuments(options.state ?? {});
        const state: BridgeStateSnapshot = {
          activeDocumentCloudModelGuid: null,
          activeDocumentCloudModelUrn: null,
          activeDocumentCloudProjectGuid: null,
          activeDocumentIsFamilyDocument: false,
          activeDocumentIsModelInCloud: false,
          activeDocumentIsWorkshared: false,
          activeDocumentKey: openDocuments.find((doc) => doc.isActive)?.key ?? null,
          activeDocumentObservedAtUnixMs: 1,
          activeDocumentPath: "C:/model.rvt",
          activeDocumentTitle: openDocuments.find((doc) => doc.isActive)?.title ?? null,
          documentIdentity: "sdk-open-v1",
          hasActiveDocument: openDocuments.some((doc) => doc.isActive),
          revitVersion: "test",
          runtimeAssemblies: [],
          runtimeFramework: "test",
          sharedParametersFilename: null,
          ...options.state,
          openDocuments,
        };
        const transport: SdkSessionTransport = {
          lane: hostOwnership.lane,
          sourceRoot: hostOwnership.sourceRoot,
          installedRoot: hostOwnership.installedRoot,
          serviceName: hostOwnership.serviceName,
          sdkSessionId: options.sdkSessionId ?? "4242",
          buildStamp: null,
          sendOp: (request, beforeWrite) =>
            Effect.gen(function* () {
              const refusal = beforeWrite?.();
              if (refusal) return yield* Effect.fail(refusal);
              yield* Effect.promise(() => markDispatched(request.requestId, "bridge"));
              yield* Queue.offer(outgoing, request);
            }),
          cancelOp: (requestId) =>
            Effect.gen(function* () {
              yield* Queue.offer(cancels, requestId);
              if (options.onCancel) return yield* options.onCancel(requestId);
              return {
                requestId,
                cancelled: true,
                message: "Revit accepted cancellation.",
              };
            }),
        };
        const session = yield* dispatcher.register({
          sessionId,
          processId,
          processStartUtcUnixMs,
          transport,
          state,
        });
        yield* dispatcher.notifyFleetChange;
        yield* emit({
          sessionId,
          kind: "connected",
          docTitle: state.activeDocumentTitle ?? null,
          documents: rosterKeys(state),
        });
        return {
          bridge,
          session,
          sessionId,
          target: { session: sessionId, ...selectedAct },
          openDocuments,
          outgoing,
          cancels,
          complete: (requestId, outcome) => completeSdkOp(session.requests, requestId, outcome),
          updateState: (next) =>
            Effect.gen(function* () {
              const before = yield* Ref.get(session.state);
              yield* Ref.set(session.state, next);
              yield* dispatcher.notifyFleetChange;
              yield* emit(rosterChange(sessionId, before, next));
            }),
          emit,
          disconnect: Ref.set(session.transport, null),
          reconnect: Ref.set(session.transport, transport),
          end: dispatcher.endIncarnation(session),
        };
      }),
    };

    return Context.empty().pipe(
      Context.add(RevitBridge, bridge),
      Context.add(TestSdkBridge, control),
    );
  }),
);
