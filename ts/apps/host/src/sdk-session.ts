import type { DoorFailure, ResolvedSdkSession } from "@pe/host-internal/request-contracts";
import { RequestIdentity } from "@pe/host-internal/request-identity";
import {
  documentActTargetSchema,
  documentKeySchema,
  resolveDocumentAct,
  resolveDocumentKey,
  sameOpenFence,
  sdkSessionTargetSchema,
} from "@pe/host-contracts/agent";
import { Context, Effect, Layer } from "effect";
import type { How, Resolved } from "@pe/host-contracts/pe-revit-contract";
import {
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
  HOST_RPC_SDK_SESSION_HEADER,
  type HostSessionScope,
} from "@pe/host-contracts/operation-types";
import {
  BridgeError,
  NoRevitSession,
  RevitBridge,
  type BridgeEvidence,
  type BridgeSessionView,
} from "@pe/host-internal/bridge";
import { runtimeOwnerRejection } from "@pe/host-contracts/node/service-identity";
import { hostOwnership } from "./host-ownership.ts";
import { runPeRevitCli } from "./session-route.ts";

/** Promise boundary for the host's SDK and native-read adapters. */
export function runSdkBoundary<A, E>(effect: Effect.Effect<A, E>, options?: Effect.RunOptions) {
  // effect-edge: island, phase 5
  return Effect.runPromise(effect, options);
}

const refusal = (message: string, result?: unknown) =>
  new BridgeError(message, 409, { notDispatched: true, result });
const refuse = (message: string, result?: unknown) => Effect.fail(refusal(message, result));

const sessionRequired = () => {
  const evidence: BridgeEvidence = { notDispatched: true };
  return new BridgeError({
    message:
      "session-required: name the Revit session (bridge session id, SDK session, or document key); the host never picks one for you",
    status: 409,
    problem: "session-required",
    evidence,
    nativeOutcome: "never-dispatched",
  });
};

type SdkDriver = (args: readonly string[]) => Effect.Effect<string, unknown>;
export const SdkDriver = Context.Service<SdkDriver>("SdkDriver");
export const HOST_RPC_DOCUMENT_FENCE_HEADER = "x-pe-document-fence";

export function readSessionScope(headers: Record<string, string | undefined>): HostSessionScope {
  const raw = headers[HOST_RPC_SDK_SESSION_HEADER];
  const key = headers[HOST_RPC_DOCUMENT_KEY_HEADER];
  const fence = headers[HOST_RPC_DOCUMENT_FENCE_HEADER];
  if (key !== undefined && !key) throw Error("Pass one document key");
  return {
    ...(key === undefined ? {} : { documentKey: decodeURIComponent(key) }),
    ...(fence === undefined
      ? {}
      : {
          documentFence: documentActTargetSchema.parse({
            key: key && decodeURIComponent(key),
            fence: JSON.parse(decodeURIComponent(fence)),
          }).fence,
        }),
    ...(raw === undefined ? {} : { session: sdkSessionTargetSchema.parse(JSON.parse(raw)) }),
    ...(headers[HOST_RPC_BRIDGE_SESSION_HEADER] === undefined
      ? {}
      : { bridgeSessionId: headers[HOST_RPC_BRIDGE_SESSION_HEADER] }),
  };
}

type AttachmentTarget =
  | { session: string }
  | { sdkSession: string }
  | { id: string }
  | { documentKey: string };

const resolveAttachment = Effect.fn("SdkSession.resolveAttachment")(function* (
  bridge: Pick<RevitBridge["Service"], "list">,
  target: AttachmentTarget,
) {
  const sessions = yield* bridge.list;
  let matches = sessions.filter((s) =>
    "session" in target
      ? s.sessionId === target.session
      : "documentKey" in target
        ? s.connected && s.state?.openDocuments.some((doc) => doc.key === target.documentKey)
        : s.connected &&
          ("sdkSession" in target
            ? s.sdkSessionId === target.sdkSession
            : s.sessionId === target.id || s.sdkSessionId === target.id),
  );
  if (matches.length === 0 && "id" in target) {
    matches = sessions.filter((s) => s.connected && s.state?.revitVersion === target.id);
  }
  const match = matches[0];
  if (matches.length !== 1 || !match?.sessionId)
    return yield* new NoRevitSession({
      asked:
        "session" in target
          ? `bridge session ${target.session}`
          : "sdkSession" in target
            ? `SDK session ${target.sdkSession}`
            : "documentKey" in target
              ? `document ${target.documentKey}${matches.length > 1 ? " (ambiguous)" : ""}`
              : `session ${target.id}${matches.length > 1 ? " (ambiguous)" : ""}`,
      attached: sessions.flatMap((s) => (s.sessionId ? [s.sessionId] : [])),
    });
  return { ...match, sessionId: match.sessionId };
});

function toResolvedMeta(
  socket: BridgeSessionView & { sessionId: string },
  matchedByYear: boolean,
): Resolved {
  const how: How = !socket.sdkSessionId ? "observed" : matchedByYear ? "existing" : "pinned";
  const observedMs = socket.state?.activeDocumentObservedAtUnixMs;
  return {
    buildStamp: socket.buildStamp ?? null,
    how,
    id: socket.sdkSessionId ?? null,
    installedRoot: socket.installedRoot ?? null,
    observedAtUtc: observedMs && observedMs > 0 ? new Date(observedMs).toISOString() : null,
    origin: socket.sdkSessionId ? "bridge" : "observed",
    payload: socket.lane === "dev" ? "checkout" : (socket.lane ?? null),
    pid: socket.processId ?? null,
    processStartUtc:
      socket.processStartUtcUnixMs != null
        ? new Date(socket.processStartUtcUnixMs).toISOString()
        : null,
    sourceRoot: socket.sourceRoot ?? null,
  };
}

/** Resolve scope directly against SDK-verified live bridge attachments (no dual caches, no CLI spawn). */
const resolveSdkCore = Effect.fn("SdkSession.sdk")(function* (
  bridge: Pick<RevitBridge["Service"], "list">,
  scope: HostSessionScope,
) {
  const sockets = yield* bridge.list;
  const documentKey = scope.documentKey;
  if (documentKey === undefined && scope.documentFence)
    return yield* refuse("stale-fence: the document opening changed before admission");

  let match:
    | (NonNullable<BridgeSessionView["state"]>["openDocuments"][number] & { session: string })
    | undefined;
  if (documentKey !== undefined) {
    const key = documentKeySchema.safeParse(documentKey).data;
    if (!key) return yield* refuse("document-closed");
    const roster = sockets.flatMap((socket) =>
      socket.connected && socket.sessionId && !runtimeOwnerRejection(hostOwnership, socket)
        ? (socket.state?.openDocuments ?? []).map((doc) => ({ ...doc, session: socket.sessionId! }))
        : [],
    );
    const resolved = scope.documentFence
      ? resolveDocumentAct(
          { key, fence: scope.documentFence, session: scope.bridgeSessionId },
          roster,
        )
      : resolveDocumentKey(key, roster, scope.bridgeSessionId);
    if (resolved.kind === "stale-fence")
      return yield* refuse("stale-fence: the document opening changed before admission");
    if (resolved.kind !== "resolved") return yield* refuse(resolved.kind);
    match = resolved.document;
  }

  const target =
    scope.session === undefined ? undefined : sdkSessionTargetSchema.parse(scope.session);
  const bridgeSessionId = match?.session ?? scope.bridgeSessionId;
  if (!bridgeSessionId && !target) return yield* Effect.fail(sessionRequired());

  const connected = sockets.filter(
    (
      s,
    ): s is BridgeSessionView & {
      sessionId: string;
      processId: number;
      processStartUtcUnixMs: number;
    } => Boolean(s.connected && s.sessionId && s.processId && s.processStartUtcUnixMs),
  );

  let matchedByYear = false;
  let candidates = connected.filter((s) => {
    if (bridgeSessionId && s.sessionId !== bridgeSessionId) return false;
    if (!target) return true;
    if ("session" in target) {
      return (
        s.sdkSessionId === target.session &&
        s.processId === target.processIncarnation.pid &&
        s.processStartUtcUnixMs === target.processIncarnation.startedAt
      );
    }
    if ("id" in target && target.id !== undefined) return s.sdkSessionId === target.id;
    if ("pid" in target && target.pid !== undefined) return s.processId === target.pid;
    return false;
  });
  if (candidates.length === 0 && target && "id" in target && target.id !== undefined) {
    matchedByYear = true;
    candidates = connected.filter(
      (s) =>
        (!bridgeSessionId || s.sessionId === bridgeSessionId) &&
        s.state?.revitVersion === target.id,
    );
  }

  if (candidates.length !== 1) {
    if (target && "session" in target)
      return yield* refuse("The exact SDK session process incarnation is no longer available");
    return yield* refuse(
      candidates.length > 1
        ? "More than one bridge attachment matches the session selector"
        : "The exact bridge attachment is no longer available",
    );
  }
  const socket = candidates[0]!;
  const rejection = runtimeOwnerRejection(hostOwnership, socket);
  if (rejection) return yield* refuse(rejection);

  const open = match
    ? socket.state?.openDocuments.filter((doc) => doc.key === documentKey)
    : undefined;
  const opening = open?.[0];
  if (
    match &&
    (!opening ||
      open?.length !== 1 ||
      opening.openId !== match.openId ||
      (match.fence && (!opening.fence || !sameOpenFence(match.fence, opening.fence))))
  )
    return yield* refuse("The exact product document lifetime is no longer open");

  return {
    ...socket,
    resolved: toResolvedMeta(socket, matchedByYear),
    document: documentActTargetSchema.safeParse({ key: documentKey, fence: opening?.fence }).data,
    keyed: match !== undefined,
  };
});

const resolveSdk = (bridge: Pick<RevitBridge["Service"], "list">, scope: HostSessionScope = {}) =>
  resolveSdkCore(bridge, scope);

export type SdkSession = Effect.Success<ReturnType<typeof resolveSdkCore>>;
export const sdkSession = resolveSdk;

type ResolvedSession = SdkSession & ResolvedSdkSession;
const SdkSessionService = Context.Service<
  import("@pe/host-internal/request-contracts").SdkSession,
  {
    readonly resolve: (
      scope: Readonly<HostSessionScope>,
    ) => Effect.Effect<
      ResolvedSession,
      DoorFailure,
      import("@pe/host-internal/request-contracts").RequestIdentity
    >;
    readonly resolveAttachment: (
      target: AttachmentTarget,
    ) => Effect.Effect<
      ResolvedSession,
      DoorFailure,
      import("@pe/host-internal/request-contracts").RequestIdentity
    >;
  }
>("SdkSession");

const SdkSessionLayer = Layer.effect(
  SdkSessionService,
  Effect.gen(function* () {
    const bridge = yield* RevitBridge;
    const resolve = Effect.fn("SdkSession.resolve")(function* (scope: Readonly<HostSessionScope>) {
      yield* RequestIdentity;
      const resolved = yield* resolveSdkCore(bridge, scope);
      if (resolved.keyed && !resolved.document)
        return yield* refuse("The document's roster row has no fence yet; retry admission");
      if (
        scope.documentFence &&
        (!resolved.document || !sameOpenFence(scope.documentFence, resolved.document.fence))
      )
        return yield* refuse("stale-fence: the document opening changed before read admission");
      return {
        ...resolved,
        processIncarnation: {
          pid: resolved.processId,
          startedAt: resolved.processStartUtcUnixMs,
        },
        openDocumentLifetime: resolved.document ?? { kind: "session-only" as const },
      };
    });
    return {
      resolve,
      resolveAttachment: Effect.fn("SdkSession.resolveAttachment")(function* (
        target: AttachmentTarget,
      ) {
        const attachment = yield* resolveAttachment(bridge, target).pipe(
          Effect.mapError((error) => new BridgeError(error.message, 409, { notDispatched: true })),
        );
        return yield* resolve({ bridgeSessionId: attachment.sessionId });
      }),
    };
  }),
);

export const SdkSession = Object.assign(SdkSessionService, {
  resolve: resolveAttachment,
  sdk: resolveSdk,
  layer: SdkSessionLayer,
});

export const SdkDriverLive = Layer.succeed(SdkDriver, (args) =>
  runPeRevitCli(args).pipe(Effect.timeout("30 seconds")),
);
