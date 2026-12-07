import { Context, type Effect, type PubSub } from "effect";
import type { HttpServerRequest, HttpServerResponse } from "effect/http";
import type { BridgeStateSnapshot, Lane } from "@pe/host-contracts/contracts";
import { sameOpenFence, type DocumentKey, type OpenFence } from "@pe/agent-contracts";
import type { DocumentActTarget } from "@pe/agent-contracts";
import type { QueueHolder } from "@pe/agent-contracts/value";
import type {
  BridgeError,
  NoRevitSession,
  NativeDispatchHandle,
  ShellDispatchPort,
} from "./dispatch.ts";
import type { ReadingDemand } from "./native-read.ts";
import type { DoorFailure } from "./request-contracts.d.ts";

export { BridgeError, NoRevitSession, type BridgeEvidence } from "./dispatch.ts";

export type BridgeSessionView = {
  readonly connected: boolean;
  /** The BROKER's id: hash(pid + processStartUtc). Not the pe-revit session id. */
  readonly sessionId?: string;
  readonly processId?: number;
  readonly processStartUtcUnixMs?: number | null;
  readonly lane?: Lane | null;
  readonly sourceRoot?: string | null;
  readonly installedRoot?: string | null;
  readonly serviceName?: string | null;
  readonly runtimeMatch?: "verified" | "unknown" | "disconnected" | "refused";
  /** The id `pe-revit session list` prints for this session, when the payload reported one. */
  readonly sdkSessionId?: string | null;
  readonly buildStamp?: string | null;
  readonly state?: BridgeStateSnapshot;
  readonly modal?: {
    readonly title: string;
    readonly class: string;
    readonly handle: string | null;
    readonly waitingObservationId?: string | null;
    readonly waitingMessage?: string | null;
  } | null;
  /** Jobs physically retained in the line, waiting (each holds its payload). Diagnostic. */
  readonly lineJobs?: number;
  readonly lineBytes?: number;
};

/**
 * Find a connected roster row by exact fence, or resolve an unqualified key if it is unique.
 */
export function rosterRow(
  sessions: readonly BridgeSessionView[],
  key: DocumentKey,
  fence?: OpenFence,
) {
  const rows = sessions.flatMap(({ connected, sessionId, state }) =>
    connected && sessionId
      ? (state?.openDocuments ?? [])
          .filter(
            (document) =>
              document.key === key &&
              (!fence || (!!document.fence && sameOpenFence(document.fence, fence))),
          )
          .map((document) => ({ sessionId, document }))
      : [],
  );
  return rows.length === 1 ? rows[0] : undefined;
}

/**
 * A bridge frame worth relaying to browsers: Revit events, state syncs, connects/disconnects.
 * A bridge event worth relaying to browsers. `origin` carries the caller's x-pe-origin where one
 * exists. These four frames are Revit-originated, so it is usually absent.
 */
export type HostBridgeEvent = {
  readonly sessionId: string;
  readonly kind: "event" | "state-sync" | "connected" | "disconnected";
  readonly eventName?: string;
  readonly payloadJson?: string | null;
  readonly origin?: string;
  /** Active document title at the moment of the event (connected/disconnected/state-sync). */
  readonly docTitle?: string | null;
  /** state-sync only: set (with prevDocTitle) when the active document actually changed. */
  readonly docChanged?: boolean;
  readonly prevDocTitle?: string | null;
  /** The keys this session's roster holds at the event; its last roster for a disconnect. */
  readonly documents?: readonly DocumentKey[];
  /** state-sync only: keys whose open lifetime ended since the previous roster. A reopen counts. */
  readonly closedDocuments?: readonly DocumentKey[];
  /** state-sync only: keys with a new open lifetime. */
  readonly openedDocuments?: readonly DocumentKey[];
  /** Changed keys: model edits on document-changed, or binding/active changes on state-sync. */
  readonly changedDocuments?: readonly DocumentKey[];
};

/**
 * What one bridge event makes stale, for every store of document-owned state. A store names its
 * session (session-scoped state) or its document key, and learns why that state is stale now. A
 * store never holds an open id: the frame decoder joins the wire's ids to the roster (ADR 0060).
 */
export function staleBy(event: HostBridgeEvent) {
  return (scope: { readonly session: string } | { readonly key: DocumentKey }) => {
    const lifecycle =
      event.kind === "disconnected" || event.kind === "connected" ? event.kind : undefined;
    if ("session" in scope) return scope.session === event.sessionId ? lifecycle : undefined;
    const held = event.documents?.includes(scope.key) ?? false;
    if (lifecycle) return held ? lifecycle : undefined;
    if (event.kind === "state-sync") {
      if (event.openedDocuments?.includes(scope.key)) return "changed" as const;
      return event.closedDocuments?.includes(scope.key) ? ("closed" as const) : undefined;
    }
    return event.eventName === "document-changed" &&
      (event.changedDocuments?.includes(scope.key) ?? held)
      ? ("changed" as const)
      : undefined;
  };
}

// Exact attachment registry. Session selection belongs to the SDK.
/** Document dispatch can constrain a key to one attachment and pin an exact opening. */
export type BridgeDocument =
  | {
      readonly kind: "key";
      readonly key: DocumentKey;
      readonly fence?: DocumentActTarget["fence"];
      readonly session?: string;
    }
  | { readonly kind: "none" };

export class RevitBridge extends Context.Service<
  RevitBridge,
  {
    readonly invoke: (
      operationKey: string,
      payload: unknown,
      /** The exact act a write on a document carries; null for a read or a documentless op. */
      documentAct: DocumentActTarget | null,
      /** Required for documentless calls; otherwise asserts the admitted attachment. */
      bridgeSessionId: string | undefined,
      document: BridgeDocument,
      requestId: string | undefined,
    ) => Effect.Effect<
      {
        value: unknown;
        target: {
          session: string;
          document: string | null;
          documentKey: DocumentKey | null;
          /** The exact lifetime the reply confirmed; null for a documentless op. */
          ranOn: DocumentActTarget | null;
        };
      },
      BridgeError | NoRevitSession
    >;
    /** Independent caller answer and native settlement, owned by the queued job. */
    readonly invokeHandle: (
      operationKey: string,
      payload: unknown,
      bridgeSessionId: string | undefined,
      document: BridgeDocument,
      requestId: string | undefined,
      demand: ReadingDemand | undefined,
      label: string | undefined,
    ) => Effect.Effect<NativeDispatchHandle, DoorFailure>;
    readonly observeHolder: (session: string, notify: (holder: QueueHolder) => void) => () => void;
    readonly bindShellDispatch?: (owner: ShellDispatchPort) => () => void;
    readonly documentAddress: (key: DocumentKey) => string | null | undefined;
    /** Retire only a host-queued request; never send op.cancel to Revit. */
    readonly cancelQueued: (
      requestIds: Effect.Effect<readonly string[], BridgeError>,
    ) => Effect.Effect<void, BridgeError>;
    readonly snapshot: (bridgeSessionId?: string) => Effect.Effect<BridgeSessionView>;
    readonly list: Effect.Effect<readonly BridgeSessionView[]>;
    readonly lastRegistrationRefusal: Effect.Effect<string | null>;
    readonly handleConnection: (
      req: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<HttpServerResponse.HttpServerResponse>;
    readonly events: PubSub.PubSub<HostBridgeEvent>;
    /** Synchronous public observation tap; a slow network reader never backpressures the bridge. */
    readonly subscribe: (listener: (event: HostBridgeEvent) => void) => () => void;
  }
>()("RevitBridge") {}
