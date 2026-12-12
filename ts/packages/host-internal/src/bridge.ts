import { Context, type Effect, type PubSub } from "effect";
import type { BridgeStateSnapshot, Lane } from "@pe/host-contracts/contracts";
import {
  sameOpenFence,
  type DocumentActTarget,
  type DocumentKey,
  type OpenFence,
} from "@pe/host-contracts/agent";
import type {
  BridgeError,
  NativeDispatchHandle,
  NoRevitSession,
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
};

/** Find a connected roster row by exact fence, or resolve an unqualified key if it is unique. */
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

/** A bridge frame worth relaying to browsers: Revit events, state syncs, connects/disconnects. */
export type HostBridgeEvent = {
  readonly sessionId: string;
  readonly kind: "event" | "state-sync" | "connected" | "disconnected";
  readonly eventName?: string;
  readonly payloadJson?: string | null;
  readonly origin?: string;
  readonly docTitle?: string | null;
  readonly docChanged?: boolean;
  readonly prevDocTitle?: string | null;
  readonly documents?: readonly DocumentKey[];
  readonly closedDocuments?: readonly DocumentKey[];
  readonly openedDocuments?: readonly DocumentKey[];
  readonly changedDocuments?: readonly DocumentKey[];
};

/** What one bridge event makes stale, for every store of document-owned state. */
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
      documentAct: DocumentActTarget | null,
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
          ranOn: DocumentActTarget | null;
        };
      },
      BridgeError | NoRevitSession
    >;
    readonly invokeHandle: (
      operationKey: string,
      payload: unknown,
      bridgeSessionId: string | undefined,
      document: BridgeDocument,
      requestId: string | undefined,
      demand: ReadingDemand | undefined,
      label: string | undefined,
    ) => Effect.Effect<NativeDispatchHandle, DoorFailure>;
    readonly bindShellDispatch?: (owner: ShellDispatchPort) => () => void;
    readonly snapshot: (bridgeSessionId?: string) => Effect.Effect<BridgeSessionView>;
    readonly list: Effect.Effect<readonly BridgeSessionView[]>;
    readonly events: PubSub.PubSub<HostBridgeEvent>;
    readonly subscribe: (listener: (event: HostBridgeEvent) => void) => () => void;
  }
>()("RevitBridge") {}
