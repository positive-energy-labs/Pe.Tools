import { Context, type Effect, type PubSub } from "effect";
import type { HttpServerRequest, HttpServerResponse } from "effect/http";
import type { BridgeStateSnapshot, Lane } from "@pe/host-contracts/contracts";
import type { DocumentKey } from "@pe/agent-contracts";
import type { DocumentActTarget, DocumentRef } from "@pe/agent-contracts";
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
  /** Jobs physically retained in the line, waiting (each holds its payload). Diagnostic. */
  readonly lineJobs?: number;
  readonly lineBytes?: number;
};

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
  /** State-sync's exact lifetimes, so readers fence document close synchronously. */
  readonly openDocumentIds?: readonly string[];
};

/**
 * What one bridge event makes stale, for every store of document-owned state: asked with a session
 * and its open document (none for session-scoped state), it answers why that state is stale now.
 */
export function staleBy(event: HostBridgeEvent) {
  let changed: unknown;
  if (event.kind === "event" && event.eventName === "document-changed") {
    try {
      changed = JSON.parse(event.payloadJson ?? "{}").changedOpenIds;
    } catch {
      changed = null;
    }
  }
  return (session: string, openId?: string) => {
    if (session !== event.sessionId) return undefined;
    if (event.kind === "disconnected" || event.kind === "connected") return event.kind;
    if (!openId) return undefined;
    if (event.kind === "state-sync")
      return event.openDocumentIds && !event.openDocumentIds.includes(openId)
        ? ("closed" as const)
        : undefined;
    return event.eventName === "document-changed" &&
      (!Array.isArray(changed) || changed.includes(openId))
      ? ("changed" as const)
      : undefined;
  };
}

// Exact attachment registry. Session selection belongs to the SDK.
/** An asserted key, or a call that selects only an open/session without asserting a key. */
export type BridgeReadSelection = string | { readonly kind: "unkeyed" };

export class RevitBridge extends Context.Service<
  RevitBridge,
  {
    readonly invoke: (
      operationKey: string,
      payload: unknown,
      /** The exact act a write on a document carries; null for a read or a documentless op. */
      documentAct: DocumentActTarget | null,
      bridgeSessionId: string | undefined,
      openDocumentId: string | null | undefined,
      requestId: string | undefined,
      read: BridgeReadSelection,
    ) => Effect.Effect<
      {
        value: unknown;
        target: {
          session: string;
          document: string | null;
          documentKey: DocumentKey | null;
          documentRef?: DocumentRef;
        };
      },
      BridgeError | NoRevitSession
    >;
    /** Independent caller answer and native settlement, owned by the queued job. */
    readonly invokeHandle: (
      operationKey: string,
      payload: unknown,
      bridgeSessionId: string | undefined,
      openDocumentId: string | null | undefined,
      requestId: string | undefined,
      demand: ReadingDemand | undefined,
      label: string | undefined,
      read: BridgeReadSelection,
    ) => Effect.Effect<NativeDispatchHandle, DoorFailure>;
    readonly observeHolder: (session: string, notify: (holder: QueueHolder) => void) => () => void;
    readonly bindShellDispatch?: (owner: ShellDispatchPort) => () => void;
    readonly documentAddress: (ref: DocumentRef) => string | null | undefined;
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
