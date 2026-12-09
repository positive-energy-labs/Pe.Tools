import type { DoorFailure, ResolvedSdkSession } from "@pe/host-internal/request-contracts";
import { RequestIdentity } from "@pe/host-internal/request-identity";
import {
  documentActTargetSchema,
  documentKeySchema,
  resolveDocumentAct,
  resolveDocumentKey,
  sameOpenFence,
  sdkSessionTargetSchema,
} from "@pe/agent-contracts";
import { Context, Effect, Layer } from "effect";
import { NodeServices } from "@effect/platform-node";
import {
  docListArgv,
  type DocListResult,
  type Resolved,
} from "@pe/host-contracts/pe-revit-contract";
import {
  HOST_RPC_SDK_SESSION_HEADER,
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
  type HostSessionScope,
} from "@pe/host-contracts/operation-types";
import {
  BridgeError,
  NoRevitSession,
  RevitBridge,
  type BridgeEvidence,
  type BridgeSessionView,
} from "@pe/host-internal/bridge";
import { parsePeRevitEnvelope, peRevitLauncher } from "./pe-revit-launch.ts";
import { runPeRevitCli } from "./session-route.ts";
import type { SdkReceiptReader } from "./native-receipts.ts";
import { hostOwnership } from "./host-ownership.ts";
import { hostServiceName, runtimeOwnerRejection } from "@pe/host-contracts/service-identity";

/** Promise boundary for the host's SDK and native-read adapters. */
export function runSdkBoundary<A, E>(effect: Effect.Effect<A, E>, options?: Effect.RunOptions) {
  // effect-edge: island, phase 5
  return Effect.runPromise(effect, options);
}

/** Transitional: phase 5 I deletes readSdk with its remaining consumers. Do not add imports. */
export const readSdk: SdkReceiptReader = (args, signal) =>
  runSdkBoundary(
    runPeRevitCli(args).pipe(Effect.provide(NodeServices.layer), Effect.timeout("30 seconds")),
    { signal },
  );
const refusal = (message: string, result?: unknown) =>
  new BridgeError(message, 409, { notDispatched: true, result });
const refuse = (message: string, result?: unknown) => Effect.fail(refusal(message, result));
/**
 * The caller named no Revit: no bridge session, SDK session or document key. The host never picks
 * the sole attached Revit or runs the SDK default ladder for a caller; only the in-Revit WebView
 * defaults to its own hosting session, and it does so by naming that session.
 */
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
type ResolutionCache = Map<string, { resolved: Resolved; sessionId: string }>;
type SdkDriver = (args: readonly string[]) => Effect.Effect<string, unknown>;
export const SdkDriver = Context.Service<SdkDriver>("SdkDriver");
export const HOST_RPC_DOCUMENT_FENCE_HEADER = "x-pe-document-fence";

export function readSessionScope(headers: Record<string, string | undefined>): HostSessionScope {
  const raw = headers[HOST_RPC_SDK_SESSION_HEADER];
  const key = headers[HOST_RPC_DOCUMENT_KEY_HEADER];
  const fence = headers[HOST_RPC_DOCUMENT_FENCE_HEADER];
  if (key !== undefined && !key) throw Error("Pass one document key");
  // Absent selectors stay absent: this same scope is the native capture/replay JSON fence.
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

/** The SDK runs its ladder. An exact product reference constrains it to the held process. */
const resolveSdkCore = Effect.fn("SdkSession.sdk")(function* (
  bridge: Pick<RevitBridge["Service"], "list">,
  scope: HostSessionScope,
  read: SdkDriver,
  cache: ResolutionCache,
) {
  const documentKey = scope.documentKey;
  const matchesDocument = (doc: NonNullable<BridgeSessionView["state"]>["openDocuments"][number]) =>
    doc.key === documentKey;
  const socketsAtAdmission = yield* bridge.list;
  if (documentKey === undefined && scope.documentFence)
    return yield* refuse("stale-fence: the document opening changed before admission");
  let match;
  if (documentKey !== undefined) {
    const key = documentKeySchema.safeParse(documentKey).data;
    if (!key) return yield* refuse("document-closed");
    const roster = socketsAtAdmission.flatMap((socket) => {
      const { sessionId } = socket;
      return socket.connected && sessionId && !runtimeOwnerRejection(hostOwnership, socket)
        ? (socket.state?.openDocuments ?? []).map((doc) => ({ ...doc, session: sessionId }))
        : [];
    });
    const session = scope.bridgeSessionId;
    const resolved = scope.documentFence
      ? resolveDocumentAct({ key, fence: scope.documentFence, session }, roster)
      : resolveDocumentKey(key, roster, session);
    if (resolved.kind === "stale-fence")
      return yield* refuse("stale-fence: the document opening changed before admission");
    if (resolved.kind !== "resolved") return yield* refuse(resolved.kind);
    match = resolved.document;
  }
  const bridgeSessionId = match?.session ?? scope.bridgeSessionId;
  const target =
    scope.session === undefined ? undefined : sdkSessionTargetSchema.parse(scope.session);
  const exact = target && "session" in target ? target : undefined;
  const selection = target && "session" in target ? { id: target.session } : target;
  const exactAttachment = exact
    ? yield* resolveAttachment(bridge, { sdkSession: exact.session }).pipe(
        Effect.mapError((error) => refusal(error.message)),
      )
    : undefined;
  const attachments = bridgeSessionId
    ? socketsAtAdmission.filter((s) => s.sessionId === bridgeSessionId)
    : [];
  if (bridgeSessionId && attachments.length !== 1)
    return yield* refuse("The exact bridge attachment is no longer available");
  const held = attachments[0] ?? exactAttachment;
  if (held && (!held.connected || !held.processId || !held.processStartUtcUnixMs))
    return yield* refuse("The exact bridge attachment is no longer available");
  if (
    exact &&
    held &&
    (held.sdkSessionId !== exact.session ||
      held.processId !== exact.processIncarnation.pid ||
      held.processStartUtcUnixMs !== exact.processIncarnation.startedAt)
  )
    return yield* refuse("The exact SDK session process incarnation is no longer available");
  // Constrain the SDK lookup to the authenticated bridge attachment when there is one.
  const attachment = held;
  const lookup =
    selection ??
    (held && (held.sdkSessionId ? { id: held.sdkSessionId } : { pid: held.processId }));
  if (!lookup) return yield* Effect.fail(sessionRequired());
  const argv = docListArgv(lookup);
  const key = JSON.stringify(argv);
  const cached = cache.get(key);
  const sockets = yield* bridge.list;
  let resolved = cached?.resolved;
  if (cached) {
    const start = Date.parse(cached.resolved.processStartUtc!);
    const matches = sockets.filter(
      (socket) =>
        socket.connected &&
        socket.sessionId === cached.sessionId &&
        socket.processId === cached.resolved.pid &&
        socket.processStartUtcUnixMs === start,
    );
    try {
      if (matches.length !== 1) throw new Error("bridge disconnected");
      process.kill(cached.resolved.pid!, 0);
    } catch {
      cache.delete(key);
      resolved = undefined;
    }
  }
  const envelope = resolved
    ? undefined
    : parsePeRevitEnvelope<DocListResult, Resolved | null>(
        yield* read(argv).pipe(
          Effect.mapError((error) => refusal(`pe-revit did not answer: ${String(error)}`)),
        ),
        argv,
        peRevitLauncher(),
      );
  if (envelope && (envelope.exitCode !== 0 || envelope.result?.state !== "ok"))
    return yield* refuse(
      envelope.diagnostics.map((d) => `${d.code}: ${d.detail}`).join("; ") ||
        `pe-revit ${envelope.result?.state}`,
      envelope,
    );
  resolved ??= envelope?.resolved ?? undefined;
  const resolvedLane =
    resolved?.payload === "checkout"
      ? "dev"
      : resolved?.payload === "installed"
        ? "installed"
        : null;
  const rejection = runtimeOwnerRejection(hostOwnership, {
    lane: resolvedLane,
    sourceRoot: resolved?.sourceRoot,
    installedRoot: resolved?.installedRoot,
    serviceName:
      resolvedLane && (resolvedLane === "installed" || resolved?.sourceRoot)
        ? hostServiceName(resolvedLane, resolved?.sourceRoot ?? null)
        : null,
  });
  if (rejection) {
    cache.delete(key);
    return yield* refuse(rejection, envelope);
  }
  const start = resolved?.processStartUtc ? Date.parse(resolved.processStartUtc) : NaN;
  const pid = resolved?.pid;
  if (
    !resolved ||
    typeof pid !== "number" ||
    !Number.isInteger(pid) ||
    pid <= 0 ||
    !Number.isFinite(start) ||
    start <= 0
  )
    return yield* refuse("SDK resolution did not provide a valid process incarnation", envelope);
  const matches = (yield* bridge.list).filter(
    (socket) =>
      socket.connected &&
      socket.sessionId &&
      socket.processId === pid &&
      socket.processStartUtcUnixMs === start,
  );
  const [socket] = matches;
  const sessionId = socket?.sessionId;
  if (!socket || !sessionId || matches.length !== 1) {
    cache.delete(key);
    return yield* refuse("The SDK resolved process has no unique bridge attachment", envelope);
  }
  // A retained public reference never adopts a later process behind the same SDK label.
  if (exact && socket.sdkSessionId !== exact.session) {
    cache.delete(key);
    return yield* refuse(
      "The exact SDK session process incarnation is no longer available",
      envelope,
    );
  }
  const socketRejection = runtimeOwnerRejection(hostOwnership, socket);
  if (socketRejection) {
    cache.delete(key);
    return yield* refuse(socketRejection, envelope);
  }
  if (
    attachment &&
    (socket.sessionId !== attachment.sessionId ||
      socket.sdkSessionId !== attachment.sdkSessionId ||
      socket.processId !== attachment.processId ||
      socket.processStartUtcUnixMs !== attachment.processStartUtcUnixMs)
  ) {
    cache.delete(key);
    return yield* refuse("The exact bridge attachment no longer matches the SDK process", envelope);
  }
  // The lifetime admitted above is still the one the key names in the resolved process.
  const open = match ? socket.state?.openDocuments.filter(matchesDocument) : undefined;
  const opening = open?.[0];
  if (
    match &&
    (!opening ||
      open?.length !== 1 ||
      opening.openId !== match.openId ||
      (match.fence && (!opening.fence || !sameOpenFence(match.fence, opening.fence))))
  )
    return yield* refuse("The exact product document lifetime is no longer open", envelope);
  cache.set(key, { resolved, sessionId });
  return {
    ...socket,
    sessionId,
    processId: pid,
    processStartUtcUnixMs: start,
    resolved,
    /** The keyed document's exact lifetime; absent for a session-scoped resolution. */
    document: documentActTargetSchema.safeParse({ key: documentKey, fence: opening?.fence }).data,
    /** True when the scope named a document, whether or not its roster row has a fence yet. */
    keyed: match !== undefined,
  };
});

// One cache for standalone resolution. A fresh Map per call made each admission step
// spawn `pe-revit doc list` twice per action. A hit is still checked against the live bridge
// socket (same session, pid and start) and the process, so a restarted or gone Revit never answers from it.
const sharedResolutions: ResolutionCache = new Map();
const resolveSdk = (
  bridge: Pick<RevitBridge["Service"], "list">,
  scope: HostSessionScope = {},
  read: SdkReceiptReader = readSdk,
) =>
  resolveSdkCore(
    bridge,
    scope,
    (args) => Effect.tryPromise({ try: () => read(args), catch: (error) => error }),
    sharedResolutions,
  ).pipe(
    Effect.tap(() =>
      Effect.sync(() => {
        while (sharedResolutions.size > 64)
          sharedResolutions.delete(sharedResolutions.keys().next().value!);
      }),
    ),
  );
export type SdkSession = Effect.Success<ReturnType<typeof resolveSdkCore>>;
export const sdkSession = resolveSdk;

/** Which attachment a caller means: its bridge id, its SDK session id, or either. */
/** `documentKey` names the one connected attachment whose roster holds that key (ADR 0060). */
type AttachmentTarget =
  | { session: string }
  | { sdkSession: string }
  | { id: string }
  | { documentKey: string };

/**
 * The one lookup of an attached Revit. A bridge id names its attachment as it is; an SDK session
 * id, or an id that may be either, names one connected attachment, never two.
 */
const resolveAttachment = Effect.fn("SdkSession.resolve")(function* (
  bridge: Pick<RevitBridge["Service"], "list">,
  target: AttachmentTarget,
) {
  const sessions = yield* bridge.list;
  const matches = sessions.filter((s) =>
    "session" in target
      ? s.sessionId === target.session
      : "documentKey" in target
        ? s.connected && s.state?.openDocuments.some((doc) => doc.key === target.documentKey)
        : s.connected &&
          ("sdkSession" in target
            ? s.sdkSessionId === target.sdkSession
            : s.sessionId === target.id || s.sdkSessionId === target.id),
  );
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

/** The attachment lookup on its service face. */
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
    const driver = yield* SdkDriver;
    const limits = { entries: 64, bytes: 1024 * 1024 };
    if (Object.values(limits).some((value) => !Number.isSafeInteger(value) || value < 1))
      return yield* Effect.die(new Error("SDK cache bounds must be positive safe integers"));
    const cache: ResolutionCache = new Map();
    let generation = 0;
    const clear = () => {
      generation++;
      cache.clear();
    };
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        bridge.subscribe((event) => {
          if (event.kind !== "event") clear();
        }),
      ),
      (release) => Effect.sync(release),
    );
    yield* Effect.addFinalizer(() => Effect.sync(clear));
    const resolve = Effect.fn("SdkSession.resolve")(function* (scope: Readonly<HostSessionScope>) {
      yield* RequestIdentity;
      // A bridge frame mid-resolution makes the evidence stale, not wrong. Admission dispatches
      // nothing, so re-admit once from scratch: every bridge, SDK, incarnation, ownership and
      // document check reruns. A second change during that pass still refuses.
      let observed = generation;
      let resolved = yield* resolveSdkCore(bridge, scope, driver, cache);
      if (generation !== observed) {
        cache.clear(); // the first pass may have cached its stale answer after the frame cleared it
        observed = generation;
        resolved = yield* resolveSdkCore(bridge, scope, driver, cache);
      }
      if (generation !== observed) {
        cache.clear();
        return yield* refuse("SDK attachment changed during resolution; retry admission");
      }
      while (
        cache.size &&
        (cache.size > limits.entries ||
          Buffer.byteLength(JSON.stringify([...cache])) > limits.bytes)
      )
        cache.delete(cache.keys().next().value!);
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
/** Required Effect service. Static attachment helpers remain only for later slice consumers. */
export const SdkSession = Object.assign(SdkSessionService, {
  resolve: resolveAttachment,
  sdk: resolveSdk,
  layer: SdkSessionLayer,
});

export const SdkDriverLive = Layer.succeed(SdkDriver, (args) =>
  runPeRevitCli(args).pipe(Effect.timeout("30 seconds")),
);
