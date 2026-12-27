import { mapSdkCustody } from "@pe/host-contracts/agent";
import { productInstallLayout } from "@pe/host-contracts/contracts";
import { normalizeSourceRoot } from "@pe/host-contracts/node/service-identity";
import {
  RevitTransport,
  TransportLost,
  type RevitRoster,
  type RevitSessionRef,
} from "@pe/host-core";
import { RevitAgentClient, type RevitAgentClientOptions } from "@pe/revit-client/client";
import {
  type HotReloadOutcome,
  type ProcessVerifyRequest,
  type ProcessVerifyResult,
  type PublicProductObservation,
  type PublicSessionObservation,
  type SeatActionResult,
  type SeatCaptureRequest,
  type SeatCaptureResult,
  type SeatDialogDismissRequest,
  type SeatDialogPressRequest,
  type SeatDialogsResult,
  type SeatFocusRequest,
  type SeatGestureRequest,
  type SeatLeaseAcquireRequest,
  type SeatLeaseInfo,
  type SeatStatusEnvelope,
  type ServeSessionHotReloadRequest,
  type ServeSessionResetRequest,
  type ServeSessionStartRequest,
  type ServeSessionStopRequest,
  type ServeUpdateApplyRequest,
  type ServeUpdateCheckRequest,
  type ServeUpdateStatusRequest,
  type SessionStartPlanResult,
  type SessionStartResult,
  type SessionStopResult,
  type UpdaterExecutionOutcome,
  type UpdaterStatusSnapshot,
} from "@pe/revit-client/operator-protocol";
import {
  DocsListResultSchema,
  OpEnvelopeSchema,
  OpsCancelResultSchema,
  RPC_METHODS,
  type CloudDownloadInput,
  type CloudDownloadResult,
  type CloudRecentResult,
  type CloudSearchInput,
  type CloudSearchResult,
  type DocsCloseInput,
  type DocsCloseResult,
  type DocsHoldingsInput,
  type DocsOpenInput,
  type DocsReloadInput,
  type DocsReloadResult,
  type DocsSaveInput,
  type DocsSaveResult,
  type DocumentHoldings,
  type JsonValue,
  type OpEnvelope,
  type OpRequestEnvelope,
  type OpsCancelResult,
  type SseEventEnvelope,
  type TrackedDocumentSummary,
} from "@pe/revit-client/protocol";
import { parseProcessStartUtcToTicks } from "@pe/revit-client/process-identity";
import { Context, type Duration, Effect, Layer, Option, PubSub, Ref, Stream } from "effect";
import { join } from "node:path";
import { DesktopHostConfig, type DesktopHostConfigValue } from "../desktop-config.ts";

export const PE_TOOLS_PRODUCT_ID = "Pe.Tools" as const;
const PE_TOOLS_PRODUCT_SLUG = "PeTools" as const;

type OperatorConfig = Pick<
  DesktopHostConfigValue,
  "lane" | "serviceName" | "sourceRoot" | "installedRoot" | "rootPath" | "revitState"
>;

function revitClientOptionsForConfig(config?: OperatorConfig): RevitAgentClientOptions {
  const stateRoot =
    config?.revitState.kind === "isolated" ? config.revitState.stateRoot : undefined;
  const env = config?.revitState.kind === "isolated" ? { ...config.revitState.sdkEnv } : undefined;
  if (config?.lane === "installed") {
    return {
      cliBinary: join(
        config.installedRoot ?? config.rootPath,
        productInstallLayout["Cli:pe-revit"],
      ),
      cliPrefixArgs: [],
      expectedProductId: PE_TOOLS_PRODUCT_ID,
      ...(stateRoot ? { stateRoot } : {}),
      ...(env ? { env } : {}),
    };
  }
  const explicit = process.env.PE_REVIT_CLI?.trim();
  return {
    cliBinary: explicit || "dotnet",
    cliPrefixArgs: explicit ? [] : ["tool", "run", "pe-revit", "--"],
    expectedProductId: PE_TOOLS_PRODUCT_ID,
    ...(stateRoot ? { stateRoot } : {}),
    ...(env ? { env } : {}),
  };
}

export interface RevitOperatorService {
  readonly stateRoot: string | undefined;
  readonly listSessions: (signal?: AbortSignal) => Promise<PublicSessionObservation[]>;
  readonly getSessionStatus: (
    launchId: string,
    signal?: AbortSignal,
  ) => Promise<PublicSessionObservation>;
  readonly startSession: (
    input: ServeSessionStartRequest,
    signal?: AbortSignal,
  ) => Promise<SessionStartResult>;
  readonly planSession: (
    input: Omit<ServeSessionStartRequest, "planOnly">,
    signal?: AbortSignal,
  ) => Promise<SessionStartPlanResult>;
  readonly stopSession: (
    input: ServeSessionStopRequest,
    signal?: AbortSignal,
  ) => Promise<SessionStopResult>;
  readonly resetSession: (
    input: ServeSessionResetRequest,
    signal?: AbortSignal,
  ) => Promise<SessionStartResult>;
  readonly hotReloadSession: (
    input: ServeSessionHotReloadRequest,
    signal?: AbortSignal,
  ) => Promise<HotReloadOutcome>;
  readonly checkUpdate: (
    input: ServeUpdateCheckRequest,
    signal?: AbortSignal,
  ) => Promise<UpdaterExecutionOutcome>;
  readonly applyUpdate: (
    input: ServeUpdateApplyRequest,
    signal?: AbortSignal,
  ) => Promise<UpdaterExecutionOutcome>;
  readonly getUpdateStatus: (
    input: ServeUpdateStatusRequest,
    signal?: AbortSignal,
  ) => Promise<UpdaterStatusSnapshot>;
  readonly verifyProcess: (
    input: ProcessVerifyRequest,
    signal?: AbortSignal,
  ) => Promise<ProcessVerifyResult>;
  readonly getClaim: (requestId: string, signal?: AbortSignal) => Promise<OpEnvelope>;
  readonly seatStatus: (signal?: AbortSignal) => Promise<SeatStatusEnvelope>;
  readonly seatAcquire: (
    input: SeatLeaseAcquireRequest,
    signal?: AbortSignal,
  ) => Promise<SeatLeaseInfo>;
  readonly seatRelease: (leaseId: string, signal?: AbortSignal) => Promise<SeatActionResult>;
  readonly seatDialogs: (pid: number, signal?: AbortSignal) => Promise<SeatDialogsResult>;
  readonly seatPress: (
    input: SeatDialogPressRequest,
    signal?: AbortSignal,
  ) => Promise<SeatActionResult>;
  readonly seatDismiss: (
    input: SeatDialogDismissRequest,
    signal?: AbortSignal,
  ) => Promise<SeatActionResult>;
  readonly seatCapture: (
    input: SeatCaptureRequest,
    signal?: AbortSignal,
  ) => Promise<SeatCaptureResult>;
  readonly seatFocus: (input: SeatFocusRequest, signal?: AbortSignal) => Promise<SeatActionResult>;
  readonly seatGesture: (
    input: SeatGestureRequest,
    signal?: AbortSignal,
  ) => Promise<SeatActionResult>;
  readonly invokeOp: (
    pipeName: string,
    request: OpRequestEnvelope,
    signal?: AbortSignal,
  ) => Promise<OpEnvelope>;
  readonly getOp: (
    pipeName: string,
    requestId: string,
    signal?: AbortSignal,
  ) => Promise<OpEnvelope>;
  readonly cancelOp: (
    pipeName: string,
    requestId: string,
    reason?: string,
    signal?: AbortSignal,
  ) => Promise<OpsCancelResult>;
  readonly listDocs: (
    pipeName: string,
    signal?: AbortSignal,
  ) => Promise<readonly TrackedDocumentSummary[]>;
  readonly openDocument: (
    pipeName: string,
    input: DocsOpenInput,
    requestId?: string,
    signal?: AbortSignal,
  ) => Promise<TrackedDocumentSummary>;
  readonly closeDocument: (
    pipeName: string,
    input: DocsCloseInput,
    requestId?: string,
    signal?: AbortSignal,
  ) => Promise<DocsCloseResult>;
  readonly saveDocument: (
    pipeName: string,
    input: DocsSaveInput,
    requestId?: string,
    signal?: AbortSignal,
  ) => Promise<DocsSaveResult>;
  readonly reloadDocument: (
    pipeName: string,
    input: DocsReloadInput,
    requestId?: string,
    signal?: AbortSignal,
  ) => Promise<DocsReloadResult>;
  readonly getDocumentHoldings: (
    pipeName: string,
    input?: DocsHoldingsInput,
    signal?: AbortSignal,
  ) => Promise<DocumentHoldings>;
  readonly searchCloud: (
    pipeName: string,
    input: CloudSearchInput,
    signal?: AbortSignal,
  ) => Promise<CloudSearchResult>;
  readonly listCloudRecent: (pipeName: string, signal?: AbortSignal) => Promise<CloudRecentResult>;
  readonly downloadCloudVersion: (
    pipeName: string,
    input: CloudDownloadInput,
    requestId?: string,
    signal?: AbortSignal,
  ) => Promise<CloudDownloadResult>;
  readonly events: (
    pipeName: string,
    afterCursor?: number,
  ) => Stream.Stream<SseEventEnvelope, unknown>;
}

export class RevitOperatorClient extends Context.Service<
  RevitOperatorClient,
  RevitOperatorService
>()("pe/RevitOperatorClient") {}

async function sendPipeRpc<T>(
  client: RevitAgentClient,
  pipeName: string,
  method: string,
  params: JsonValue | undefined,
  parse: (value: unknown) => T,
  signal?: AbortSignal,
): Promise<T> {
  const response = await client.sendRawRpc(method, params, { pipeName, signal });
  if (response.error) throw new Error(response.error.message || `RPC '${method}' failed.`);
  return parse(response.result);
}

async function withPipeClient<T>(
  pipeName: string,
  opts: RevitAgentClientOptions,
  run: (client: RevitAgentClient) => Promise<T>,
): Promise<T> {
  const pipeClient = RevitAgentClient.fromPipe(pipeName, opts);
  try {
    return await run(pipeClient);
  } finally {
    await pipeClient.close().catch(() => {});
  }
}

function makeRevitOperatorService(
  client: RevitAgentClient,
  baseOpts: RevitAgentClientOptions,
): RevitOperatorService {
  const stateRoot = baseOpts.stateRoot;
  return {
    stateRoot,
    listSessions: (signal) => client.listSessions(stateRoot, signal),
    getSessionStatus: (launchId, signal) => client.getSessionStatus(launchId, stateRoot, signal),
    startSession: (input, signal) =>
      client.startSession({ ...input, ...(stateRoot ? { stateRoot } : {}) }, signal),
    planSession: (input, signal) =>
      client.planSession({ ...input, ...(stateRoot ? { stateRoot } : {}) }, signal),
    stopSession: (input, signal) =>
      client.stopSession({ ...input, ...(stateRoot ? { stateRoot } : {}) }, signal),
    resetSession: (input, signal) =>
      client.resetSession({ ...input, ...(stateRoot ? { stateRoot } : {}) }, signal),
    hotReloadSession: (input, signal) =>
      client.hotReloadSession({ ...input, ...(stateRoot ? { stateRoot } : {}) }, signal),
    checkUpdate: (input, signal) =>
      client.checkUpdate({ ...input, ...(stateRoot ? { stateRoot } : {}) }, signal),
    applyUpdate: (input, signal) =>
      client.applyUpdate({ ...input, ...(stateRoot ? { stateRoot } : {}) }, signal),
    getUpdateStatus: (input, signal) =>
      client.getUpdateStatus({ ...input, ...(stateRoot ? { stateRoot } : {}) }, signal),
    verifyProcess: (input, signal) => client.verifyProcess(input, signal),
    getClaim: (requestId, signal) =>
      client.getClaim(PE_TOOLS_PRODUCT_ID, requestId, stateRoot, signal),
    seatStatus: (signal) => client.seatStatus(signal),
    seatAcquire: (input, signal) => client.seatAcquire(input, signal),
    seatRelease: (leaseId, signal) => client.seatRelease(leaseId, signal),
    seatDialogs: (pid, signal) => client.seatDialogs(pid, signal),
    seatPress: (input, signal) => client.seatPress(input, signal),
    seatDismiss: (input, signal) => client.seatDismiss(input, signal),
    seatCapture: (input, signal) => client.seatCapture(input, signal),
    seatFocus: (input, signal) => client.seatFocus(input, signal),
    seatGesture: (input, signal) => client.seatGesture(input, signal),
    invokeOp: (pipeName, request, signal) =>
      sendPipeRpc(
        client,
        pipeName,
        RPC_METHODS.opsInvoke,
        request as unknown as JsonValue,
        (raw) => OpEnvelopeSchema.parse(raw),
        signal,
      ),
    getOp: (pipeName, requestId, signal) =>
      sendPipeRpc(
        client,
        pipeName,
        RPC_METHODS.opsGet,
        { requestId },
        (raw) => OpEnvelopeSchema.parse(raw),
        signal,
      ),
    cancelOp: (pipeName, requestId, reason, signal) =>
      sendPipeRpc(
        client,
        pipeName,
        RPC_METHODS.opsCancel,
        reason !== undefined ? { requestId, reason } : { requestId },
        (raw) => OpsCancelResultSchema.parse(raw),
        signal,
      ),
    listDocs: async (pipeName, signal) =>
      (
        await sendPipeRpc(
          client,
          pipeName,
          RPC_METHODS.docsList,
          undefined,
          (raw) => DocsListResultSchema.parse(raw),
          signal,
        )
      ).documents,
    openDocument: (pipeName, input, requestId, signal) =>
      withPipeClient(pipeName, baseOpts, (c) => c.openDocument(input, { requestId, signal })),
    closeDocument: (pipeName, input, requestId, signal) =>
      withPipeClient(pipeName, baseOpts, (c) => c.closeDocument(input, { requestId, signal })),
    saveDocument: (pipeName, input, requestId, signal) =>
      withPipeClient(pipeName, baseOpts, (c) => c.saveDocument(input, { requestId, signal })),
    reloadDocument: (pipeName, input, requestId, signal) =>
      withPipeClient(pipeName, baseOpts, (c) => c.reloadDocument(input, { requestId, signal })),
    getDocumentHoldings: (pipeName, input, signal) =>
      withPipeClient(pipeName, baseOpts, (c) => c.getDocumentHoldings(input, { signal })),
    searchCloud: (pipeName, input, signal) =>
      withPipeClient(pipeName, baseOpts, (c) => c.searchCloud(input, { signal })),
    listCloudRecent: (pipeName, signal) =>
      withPipeClient(pipeName, baseOpts, (c) => c.listCloudRecent({ signal })),
    downloadCloudVersion: (pipeName, input, requestId, signal) =>
      withPipeClient(pipeName, baseOpts, (c) =>
        c.downloadCloudVersion(input, { requestId, signal }),
      ),
    events: (pipeName, afterCursor = 0) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const controller = yield* Effect.acquireRelease(
            Effect.sync(() => new AbortController()),
            (ac) => Effect.sync(() => ac.abort()),
          );
          const pipeClient = yield* Effect.acquireRelease(
            Effect.sync(() => RevitAgentClient.fromPipe(pipeName, baseOpts)),
            (c) => Effect.promise(() => c.close().catch(() => {})),
          );
          return Stream.fromAsyncIterable(
            pipeClient.watchEvents({ afterCursor, signal: controller.signal }),
            (cause) => cause,
          );
        }),
      ),
  };
}

export function desktopRevitOperatorLayer(
  config?: OperatorConfig,
): Layer.Layer<RevitOperatorClient> {
  return Layer.effect(
    RevitOperatorClient,
    Effect.gen(function* () {
      const resolved =
        config ?? Option.getOrUndefined(yield* Effect.serviceOption(DesktopHostConfig));
      const opts = revitClientOptionsForConfig(resolved);
      const client = yield* Effect.acquireRelease(
        Effect.sync(() => new RevitAgentClient(opts)),
        (c) => Effect.promise(() => c.close().catch(() => {})),
      );
      return makeRevitOperatorService(client, opts);
    }),
  );
}

export function findPeProduct(
  observation: PublicSessionObservation,
): PublicProductObservation | null {
  return (
    observation.products.find(
      (p) =>
        p.productId.toLowerCase() === PE_TOOLS_PRODUCT_ID.toLowerCase() ||
        p.productSlug.toLowerCase() === PE_TOOLS_PRODUCT_SLUG.toLowerCase(),
    ) ?? null
  );
}

export function sessionOwnedByConfig(
  observation: PublicSessionObservation,
  config: OperatorConfig | undefined,
): boolean {
  if (!config) return true;
  if (observation.lane && observation.lane.toLowerCase() !== config.lane.toLowerCase()) {
    return false;
  }
  if (config.lane === "dev" && config.sourceRoot && observation.sourceRoot) {
    return normalizeSourceRoot(observation.sourceRoot) === normalizeSourceRoot(config.sourceRoot);
  }
  if (config.lane === "installed" && config.installedRoot && observation.installedRoot) {
    return (
      normalizeSourceRoot(observation.installedRoot) === normalizeSourceRoot(config.installedRoot)
    );
  }
  return true;
}

const DOTNET_EPOCH_DIFF_TICKS = 621355968000000000n;

export function ticksToUnixMs(
  ticks: string | null | undefined,
  fallbackIso?: string | null,
): number {
  const resolved = ticks || parseProcessStartUtcToTicks(fallbackIso ?? undefined);
  if (resolved) {
    try {
      const value = BigInt(resolved);
      if (value > DOTNET_EPOCH_DIFF_TICKS) {
        return Number((value - DOTNET_EPOCH_DIFF_TICKS) / 10_000n);
      }
    } catch {}
  }
  const parsed = fallbackIso ? Date.parse(fallbackIso) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function toSessionRef(
  observation: PublicSessionObservation,
  product: PublicProductObservation,
  config: OperatorConfig | undefined,
): RevitSessionRef | null {
  if (!observation.process || !product.pipeName) return null;
  const startUtcUnixMs = ticksToUnixMs(observation.process.startTimeUtcTicks);
  return {
    sessionId: observation.launchId,
    process: {
      id: observation.process.pid,
      startUtcUnixMs,
      instanceId: product.agentId ?? observation.launchId,
    },
    year: observation.revitMajorYear,
    sdkSessionId: observation.launchId,
    buildStamp: observation.buildStamp ?? null,
    custody: mapSdkCustody(observation.custody),
    selector: {
      lane: observation.lane ?? config?.lane ?? null,
      serviceName: config?.serviceName ?? null,
      sourceRoot: observation.sourceRoot ?? config?.sourceRoot ?? null,
      installedRoot: observation.installedRoot ?? config?.installedRoot ?? null,
    },
  };
}

export interface DesktopRevitTransportOptions {
  readonly config?: OperatorConfig;
  readonly pollInterval?: Duration.Input;
  readonly rpcTimeout?: Duration.Input;
  readonly eventsSilenceTimeout?: Duration.Input;
}

export function desktopRevitTransportLayer(
  options: DesktopRevitTransportOptions = {},
): Layer.Layer<RevitTransport, never, RevitOperatorClient> {
  return Layer.effect(
    RevitTransport,
    Effect.gen(function* () {
      const operator = yield* RevitOperatorClient;
      const contextConfig = Option.getOrUndefined(yield* Effect.serviceOption(DesktopHostConfig));
      const config = options.config ?? contextConfig;
      const pollInterval = options.pollInterval ?? "5 seconds";
      const rpcTimeout = options.rpcTimeout ?? "15 seconds";
      const eventsSilenceTimeout = options.eventsSilenceTimeout ?? "25 seconds";

      const pipes = new Map<string, string>();
      const currentRoster = yield* Ref.make<RevitRoster>({ sessions: [], complete: false });
      const rosterPubSub = yield* PubSub.sliding<RevitRoster>(16);
      let lastSignature = JSON.stringify({ sessions: [], complete: false });

      const pollOnce = Effect.gen(function* () {
        const result = yield* Effect.tryPromise({
          try: (signal) => operator.listSessions(signal),
          catch: (cause) => cause,
        }).pipe(Effect.timeout(rpcTimeout), Effect.result);
        if (result._tag !== "Success") {
          const degraded: RevitRoster = {
            sessions: (yield* Ref.get(currentRoster)).sessions,
            complete: false,
          };
          const sig = JSON.stringify(degraded);
          if (sig !== lastSignature) {
            lastSignature = sig;
            yield* Ref.set(currentRoster, degraded);
            yield* PubSub.publish(rosterPubSub, degraded);
          }
          return;
        }
        const nextPipes = new Map<string, string>();
        const sessions: RevitSessionRef[] = [];
        for (const obs of result.success) {
          if (
            obs.state === "stopped" ||
            obs.state === "failed" ||
            !sessionOwnedByConfig(obs, config)
          )
            continue;
          const product = findPeProduct(obs);
          if (!product?.pipeName) continue;
          const ref = toSessionRef(obs, product, config);
          if (!ref) continue;
          nextPipes.set(ref.sessionId, product.pipeName);
          sessions.push(ref);
        }
        pipes.clear();
        for (const [id, pipe] of nextPipes) pipes.set(id, pipe);
        sessions.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
        const nextRoster: RevitRoster = { sessions, complete: true };
        const sig = JSON.stringify(nextRoster);
        if (sig !== lastSignature) {
          lastSignature = sig;
          yield* Ref.set(currentRoster, nextRoster);
          yield* PubSub.publish(rosterPubSub, nextRoster);
        }
      });

      yield* pollOnce;
      yield* Effect.forever(Effect.sleep(pollInterval).pipe(Effect.andThen(pollOnce))).pipe(
        Effect.forkScoped,
      );

      const roster: Stream.Stream<RevitRoster> = Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(rosterPubSub);
          const initial = yield* Ref.get(currentRoster);
          return Stream.concat(Stream.make(initial), Stream.fromSubscription(subscription));
        }),
      );

      const withPipe = <A>(
        sessionId: string,
        run: (pipeName: string, signal: AbortSignal) => Promise<A>,
      ): Effect.Effect<A, TransportLost> =>
        Effect.suspend(() => {
          const pipeName = pipes.get(sessionId);
          if (!pipeName) {
            return Effect.fail(new TransportLost({ sessionId, sent: "not-sent" }));
          }
          return Effect.tryPromise({
            try: (signal) => run(pipeName, signal),
            catch: (cause) => new TransportLost({ sessionId, sent: "uncertain", cause }),
          }).pipe(
            Effect.timeout(rpcTimeout),
            Effect.catchTag("TimeoutError", (cause) =>
              Effect.fail(new TransportLost({ sessionId, sent: "uncertain", cause })),
            ),
          );
        });

      const invokeOp = Effect.fn("DesktopRevitTransport.invokeOp")(function* (
        sessionId: string,
        request: OpRequestEnvelope,
      ) {
        return yield* withPipe(sessionId, (pipeName, signal) =>
          operator.invokeOp(pipeName, request, signal),
        );
      });

      const getOp = Effect.fn("DesktopRevitTransport.getOp")(function* (
        sessionId: string,
        requestId: string,
      ) {
        return yield* withPipe(sessionId, (pipeName, signal) =>
          operator.getOp(pipeName, requestId, signal),
        );
      });

      const cancelOp = Effect.fn("DesktopRevitTransport.cancelOp")(function* (
        sessionId: string,
        requestId: string,
        reason?: string,
      ) {
        return yield* withPipe(sessionId, (pipeName, signal) =>
          operator.cancelOp(pipeName, requestId, reason, signal),
        );
      });

      const listDocs = Effect.fn("DesktopRevitTransport.listDocs")(function* (sessionId: string) {
        return yield* withPipe(sessionId, (pipeName, signal) =>
          operator.listDocs(pipeName, signal),
        );
      });

      const events = (
        sessionId: string,
        afterCursor?: number,
      ): Stream.Stream<SseEventEnvelope, TransportLost> =>
        Stream.unwrap(
          Effect.gen(function* () {
            const pipeName = pipes.get(sessionId);
            if (!pipeName) {
              return yield* new TransportLost({ sessionId, sent: "not-sent" });
            }
            return operator.events(pipeName, afterCursor).pipe(
              Stream.timeout(eventsSilenceTimeout),
              Stream.catch((cause) =>
                cause instanceof TransportLost
                  ? Stream.fail(cause)
                  : Stream.fail(new TransportLost({ sessionId, sent: "uncertain", cause })),
              ),
              Stream.concat(Stream.fail(new TransportLost({ sessionId, sent: "uncertain" }))),
            );
          }),
        );

      return RevitTransport.of({ roster, invokeOp, getOp, cancelOp, listDocs, events });
    }),
  );
}
