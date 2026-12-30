import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { mapSdkCustody } from "@pe/host-contracts/agent";
import { productInstallLayout } from "@pe/host-contracts/contracts";
import { normalizeSourceRoot } from "@pe/host-contracts/node/service-identity";
import {
  RevitTransport,
  TransportLost,
  type RevitRoster,
  type RevitSessionRef,
} from "@pe/host-core";
import {
  RevitAgentClient,
  RevitAgentRpcError,
  RevitRequestNotSentError,
  type RevitAgentClientOptions,
  type RevitPipeClient,
} from "@positive-energy/sdk-client/client";
import type {
  PublicProductObservation,
  PublicSessionObservation,
} from "@positive-energy/sdk-client/operator-protocol";
import { parseProcessStartUtcToTicks } from "@positive-energy/sdk-client/process-identity";
import {
  ERROR_CODES,
  type JsonValue,
  type OpEnvelope,
  type OpRequestEnvelope,
  type SseEventEnvelope,
} from "@positive-energy/sdk-client/protocol";
import { Context, type Duration, Effect, Layer, Option, PubSub, Ref, Stream } from "effect";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DesktopHostConfig, type DesktopHostConfigValue } from "../desktop-config.ts";

export const PE_TOOLS_PRODUCT_ID = "Pe.Tools" as const;
const PE_TOOLS_PRODUCT_SLUG = "PeTools" as const;

type OperatorConfig = Pick<
  DesktopHostConfigValue,
  "lane" | "serviceName" | "sourceRoot" | "installedRoot" | "rootPath" | "revitState"
>;

export type RevitOperatorService = RevitAgentClient;

export class RevitOperatorClient extends Context.Service<
  RevitOperatorClient,
  RevitOperatorService
>()("pe/RevitOperatorClient") {}

function resolveDevPeSdkDll(sourceRoot: string | null | undefined): string | null {
  if (process.platform !== "win32" || !sourceRoot) return null;
  try {
    const manifestPath = join(sourceRoot, ".config", "dotnet-tools.json");
    if (!existsSync(manifestPath)) return null;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      tools?: Record<string, { version?: string }>;
    };
    const version = manifest.tools?.["pesdk.cli"]?.version?.trim();
    if (!version) return null;
    const nugetRoot = process.env.NUGET_PACKAGES?.trim() || join(homedir(), ".nuget", "packages");
    const toolsRoot = join(nugetRoot, "pesdk.cli", version.toLowerCase(), "tools");
    for (const tfm of ["net10.0", "net8.0"]) {
      const dll = join(toolsRoot, tfm, "any", "pe-sdk.dll");
      if (existsSync(dll)) return dll;
    }
  } catch {}
  return null;
}

function revitClientOptionsForConfig(config?: OperatorConfig): RevitAgentClientOptions {
  const stateRoot =
    config?.revitState.kind === "isolated" ? config.revitState.stateRoot : undefined;
  const env = config?.revitState.kind === "isolated" ? { ...config.revitState.sdkEnv } : undefined;
  if (config?.lane === "installed") {
    return {
      cliBinary: join(config.installedRoot ?? config.rootPath, productInstallLayout["Cli:pe-sdk"]),
      cliPrefixArgs: [],
      expectedProductId: PE_TOOLS_PRODUCT_ID,
      ...(stateRoot ? { stateRoot } : {}),
      ...(env ? { env } : {}),
    };
  }
  const explicit = process.env.PE_SDK_CLI?.trim();
  const directDll = explicit ? null : resolveDevPeSdkDll(config?.sourceRoot);
  return {
    cliBinary: explicit || "dotnet",
    cliPrefixArgs: explicit
      ? []
      : directDll
        ? ["--roll-forward", "Major", directDll]
        : ["tool", "run", "pe-sdk", "--"],
    expectedProductId: PE_TOOLS_PRODUCT_ID,
    ...(stateRoot ? { stateRoot } : {}),
    ...(env ? { env } : {}),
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
      return yield* Effect.acquireRelease(
        Effect.sync(() => new RevitAgentClient(opts)),
        (client) => Effect.promise(() => client.close().catch(() => {})),
      );
    }),
  );
}

export function findPeProduct(
  observation: Pick<PublicSessionObservation, "products">,
): PublicProductObservation | null {
  return (
    observation.products.find(
      (p) =>
        p.productId.toLowerCase() === PE_TOOLS_PRODUCT_ID.toLowerCase() ||
        p.productSlug.toLowerCase() === PE_TOOLS_PRODUCT_SLUG.toLowerCase(),
    ) ?? null
  );
}

export function pinRefusal(
  { revitState }: Pick<OperatorConfig, "revitState">,
  launchId: string | null | undefined,
  wanted = `session '${launchId}'`,
): string | null {
  const only = revitState.kind === "isolated" ? revitState.launchId : undefined;
  return !only || launchId?.toLowerCase() === only.toLowerCase()
    ? null
    : `This Host works only with Revit session '${only}', so it did not touch ${wanted}.`;
}

export function sessionOwnedByConfig(
  observation: PublicSessionObservation,
  config: OperatorConfig | undefined,
): boolean {
  if (!config) return true;
  if (config.revitState.kind === "isolated" && config.revitState.launchId)
    return pinRefusal(config, observation.launchId, "") === null;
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
  const startUtcUnixMs = ticksToUnixMs(
    observation.process.startTimeUtcTicks,
    observation.createdAtUtc,
  );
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

export const PRE_EFFECT_REFUSAL_CODES: ReadonlySet<string> = new Set([
  ERROR_CODES.FENCE_REQUIRED,
  ERROR_CODES.DOC_FENCE_MISMATCH,
  ERROR_CODES.DOCUMENT_NOT_FOUND,
  ERROR_CODES.CENTRAL_MODEL_GUARD,
  ERROR_CODES.DOC_UNSYNCED_HELD,
  ERROR_CODES.DOC_UPGRADE_REFUSED,
  ERROR_CODES.DOC_MISSING_LINKS,
  ERROR_CODES.INVALID_REQUEST,
  ERROR_CODES.STALE_OBSERVATION,
  ERROR_CODES.ELEVATED_WINDOW_REFUSED,
  ERROR_CODES.USER_OWNED_SESSION,
  ERROR_CODES.SEAT_BUSY,
  ERROR_CODES.SEAT_LOCKED,
  ERROR_CODES.OP_NOT_FOUND,
  ERROR_CODES.UNAUTHORIZED,
  ERROR_CODES.PIPE_ACCESS_DENIED,
]);

const answeredRefusal = ({ requestId, opName }: OpRequestEnvelope) =>
  Effect.catch((lost: TransportLost): Effect.Effect<OpEnvelope, TransportLost> => {
    const { cause } = lost;
    if (
      !(cause instanceof RevitAgentRpcError) ||
      !cause.peError ||
      !PRE_EFFECT_REFUSAL_CODES.has(cause.peError.code)
    )
      return Effect.fail(lost);
    return Effect.succeed(refusal(requestId, opName, cause.peError));
  });

const refusal = (requestId: string, opName: string, error: OpEnvelope["error"]): OpEnvelope => ({
  productId: PE_TOOLS_PRODUCT_ID,
  requestId,
  opName,
  requestDigest: "",
  verdict: "rejected",
  effectKnowledge: "unchanged",
  responseAvailability: "available",
  effectClass: "readOnly",
  error,
  admittedAtUtc: new Date().toISOString(),
});

const nativeMembers = new Map<string, (typeof hostOpCatalog)[number]>(
  hostOpCatalog.map((row) => [row.key, row]),
);
const keyByMember = new Map(hostOpCatalog.map((row) => [row.member, row.key]));
export function memberRequest(request: OpRequestEnvelope): OpRequestEnvelope | undefined {
  if (request.opName === "pe.run") return request;
  const row = nativeMembers.get(request.opName);
  if (!row?.member) return undefined;
  const mode = row.effect === "Read" || row.effect === "TransactRead" ? "read" : "commit";
  const scriptAllowIrreversible =
    row.key === "scripting.execute" &&
    !!request.input &&
    typeof request.input === "object" &&
    !Array.isArray(request.input) &&
    request.input.allowIrreversible === true &&
    request.input.rollback !== true;
  const allowIrreversible =
    scriptAllowIrreversible ||
    ["document.temporary.release", "family.open", "family.build"].includes(row.key);
  return {
    ...request,
    opName: "pe.run",
    input: {
      member: row.member,
      input: request.input ?? {},
      mode,
      ...(allowIrreversible ? { allowIrreversible } : {}),
    },
  };
}

export async function memberReply(envelope: OpEnvelope, key?: string): Promise<OpEnvelope> {
  if (envelope.opName !== "pe.run" || key === "pe.run") return envelope;
  const reply = { ...envelope, opName: key ?? envelope.opName };
  const run = envelope.result;
  if (!run || typeof run !== "object" || Array.isArray(run)) {
    if (envelope.verdict === "committed" && envelope.responseAvailability === "available")
      throw Error("Missing Run response.");
    return reply;
  }
  if (run.runId !== envelope.requestId) throw Error("Run response identity mismatch.");
  let result: JsonValue = run.result ?? null;
  const handle = run.resultArtifact;
  if (
    handle &&
    typeof handle === "object" &&
    !Array.isArray(handle) &&
    typeof handle.artifactPath === "string"
  ) {
    const bytes = await readFile(handle.artifactPath);
    if (
      bytes.length !== handle.bytes ||
      createHash("sha256").update(bytes).digest("hex") !== handle.sha256
    )
      throw Error("Run artifact size or SHA-256 mismatch.");
    result = JSON.parse(bytes.toString("utf8"));
  }
  if (
    key === "host.ops.catalog" &&
    result &&
    typeof result === "object" &&
    !Array.isArray(result) &&
    Array.isArray(result.keys)
  ) {
    result = {
      ...result,
      keys: result.keys.map((id) => (typeof id === "string" ? (keyByMember.get(id) ?? id) : id)),
    };
  }
  return { ...reply, result };
}

export interface DesktopRevitTransportOptions {
  readonly config?: OperatorConfig;
  readonly pollInterval?: Duration.Input;
  readonly rpcTimeout?: Duration.Input;
  readonly eventsSilenceTimeout?: Duration.Input;
}

export function transportLostForError(sessionId: string, cause: unknown): TransportLost {
  return new TransportLost({
    sessionId,
    sent: cause instanceof RevitRequestNotSentError ? "not-sent" : "uncertain",
    cause,
  });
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

      const publishRoster = (nextRoster: RevitRoster) =>
        Effect.gen(function* () {
          const sig = JSON.stringify(nextRoster);
          if (sig === lastSignature) return;
          lastSignature = sig;
          yield* Ref.set(currentRoster, nextRoster);
          yield* PubSub.publish(rosterPubSub, nextRoster);
        });

      const pollOnce = Effect.gen(function* () {
        const result = yield* Effect.tryPromise({
          try: (signal) => operator.listSessions({ liveOnly: true }, signal),
          catch: (cause) => cause,
        }).pipe(Effect.timeout(rpcTimeout), Effect.result);
        if (result._tag !== "Success") {
          yield* publishRoster({
            sessions: (yield* Ref.get(currentRoster)).sessions,
            complete: false,
          });
          return;
        }
        const nextPipes = new Map<string, string>();
        const sessions: RevitSessionRef[] = [];
        for (const obs of result.success) {
          if (
            obs.state === "stopped" ||
            obs.state === "failed" ||
            !sessionOwnedByConfig(obs, config)
          ) {
            continue;
          }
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
        yield* publishRoster({ sessions, complete: true });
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

      const withTimeout = <A>(
        sessionId: string,
        effect: Effect.Effect<A, TransportLost>,
      ): Effect.Effect<A, TransportLost> =>
        effect.pipe(
          Effect.timeout(rpcTimeout),
          Effect.catchTag("TimeoutError", (cause) =>
            Effect.fail(new TransportLost({ sessionId, sent: "uncertain", cause })),
          ),
        );

      const withPipe = <A>(
        sessionId: string,
        run: (pipe: RevitPipeClient, signal: AbortSignal) => Promise<A>,
      ): Effect.Effect<A, TransportLost> =>
        Effect.suspend(() => {
          const pipeName = pipes.get(sessionId);
          if (!pipeName) {
            return Effect.fail(new TransportLost({ sessionId, sent: "not-sent" }));
          }
          const pipe = operator.forPipe(pipeName, PE_TOOLS_PRODUCT_ID);
          return withTimeout(
            sessionId,
            Effect.tryPromise({
              try: (signal) => run(pipe, signal),
              catch: (cause) => transportLostForError(sessionId, cause),
            }),
          );
        });

      const reconcileClaimOverStdio = (
        sessionId: string,
        requestId: string,
        sent: "not-sent" | "uncertain",
      ): Effect.Effect<OpEnvelope, TransportLost> =>
        withTimeout(
          sessionId,
          Effect.tryPromise({
            try: async (signal) => {
              try {
                return await operator.reconcileClaim(
                  PE_TOOLS_PRODUCT_ID,
                  requestId,
                  undefined,
                  signal,
                );
              } catch {
                return await operator.getClaim(PE_TOOLS_PRODUCT_ID, requestId, undefined, signal);
              }
            },
            catch: (cause) => new TransportLost({ sessionId, sent, cause }),
          }),
        );

      const invokeOp = Effect.fn("DesktopRevitTransport.invokeOp")(function* (
        sessionId: string,
        request: OpRequestEnvelope,
      ) {
        const wire = memberRequest(request);
        if (!wire)
          return refusal(request.requestId, request.opName, {
            code: ERROR_CODES.OP_NOT_FOUND,
            message: `Unknown Revit member for '${request.opName}'.`,
            retryable: false,
          });
        return yield* withPipe(sessionId, async (pipe, signal) =>
          memberReply(await pipe.invokeOp(wire, signal), request.opName),
        ).pipe(answeredRefusal(request));
      });

      const claim = Effect.fn("DesktopRevitTransport.claim")(function* (
        sessionId: string,
        requestId: string,
      ) {
        if (pipes.has(sessionId)) {
          const live = yield* Effect.result(
            withPipe(sessionId, (pipe, signal) => pipe.getOp(requestId, { signal })),
          );
          if (live._tag === "Success") return live.success;
          return yield* reconcileClaimOverStdio(sessionId, requestId, "uncertain");
        }
        return yield* reconcileClaimOverStdio(sessionId, requestId, "not-sent");
      });

      const getOp = Effect.fn("DesktopRevitTransport.getOp")(function* (
        sessionId: string,
        requestId: string,
        key?: string,
      ) {
        const envelope = yield* claim(sessionId, requestId);
        return yield* Effect.tryPromise({
          try: () => memberReply(envelope, key),
          catch: (cause) => transportLostForError(sessionId, cause),
        });
      });

      const cancelOp = Effect.fn("DesktopRevitTransport.cancelOp")(function* (
        sessionId: string,
        requestId: string,
        reason?: string,
      ) {
        return yield* withPipe(sessionId, (pipe, signal) =>
          pipe.cancelOp(requestId, { ...(reason !== undefined ? { reason } : {}), signal }),
        );
      });

      const listDocs = Effect.fn("DesktopRevitTransport.listDocs")(function* (sessionId: string) {
        return yield* withPipe(
          sessionId,
          async (pipe, signal) => (await pipe.listDocs(signal)).documents,
        );
      });

      const events = (
        sessionId: string,
        afterCursor = 0,
      ): Stream.Stream<SseEventEnvelope, TransportLost> =>
        Stream.unwrap(
          Effect.gen(function* () {
            const pipeName = pipes.get(sessionId);
            if (!pipeName) {
              return yield* new TransportLost({ sessionId, sent: "not-sent" });
            }
            const pipe = operator.forPipe(pipeName, PE_TOOLS_PRODUCT_ID);
            const { iter } = yield* Effect.acquireRelease(
              Effect.sync(() => {
                const controller = new AbortController();
                const it = pipe
                  .watchEvents({ afterCursor, signal: controller.signal })
                  [Symbol.asyncIterator]();
                return { controller, iter: it };
              }),
              ({ controller, iter: it }) =>
                Effect.sync(() => {
                  controller.abort();
                  void Promise.resolve(it.return?.()).catch(() => undefined);
                }),
            );
            let watchedChildPid = operator.childPid;
            let pendingNext: Promise<IteratorResult<SseEventEnvelope, void>> | null = null;
            return Stream.unfold(undefined, () =>
              Effect.gen(function* () {
                while (true) {
                  if (!pendingNext) {
                    pendingNext = iter.next();
                    void pendingNext.catch(() => {});
                  }
                  if (watchedChildPid === null && operator.childPid !== null) {
                    watchedChildPid = operator.childPid;
                  }
                  const next = yield* Effect.tryPromise({
                    try: () => pendingNext!,
                    catch: (cause) => {
                      pendingNext = null;
                      return new TransportLost({ sessionId, sent: "uncertain", cause });
                    },
                  }).pipe(Effect.timeoutOption(eventsSilenceTimeout));
                  if (Option.isSome(next)) {
                    pendingNext = null;
                    if (next.value.done) {
                      return yield* new TransportLost({ sessionId, sent: "uncertain" });
                    }
                    if (watchedChildPid === null && operator.childPid !== null) {
                      watchedChildPid = operator.childPid;
                    }
                    return [next.value.value, undefined] as const;
                  }
                  if (watchedChildPid !== null && operator.childPid !== watchedChildPid) {
                    pendingNext = null;
                    return yield* new TransportLost({
                      sessionId,
                      sent: "uncertain",
                      cause: new Error("pe-sdk serve child exited during watchEvents"),
                    });
                  }
                  const ping = yield* withTimeout(
                    sessionId,
                    Effect.tryPromise({
                      try: (signal) => pipe.ping(signal),
                      catch: (cause) => new TransportLost({ sessionId, sent: "uncertain", cause }),
                    }),
                  );
                  if (
                    !ping.ok ||
                    (watchedChildPid !== null && operator.childPid !== watchedChildPid)
                  ) {
                    pendingNext = null;
                    return yield* new TransportLost({
                      sessionId,
                      sent: "uncertain",
                      cause: new Error("pe-sdk serve child restarted during watchEvents"),
                    });
                  }
                }
              }),
            );
          }),
        );

      return RevitTransport.of({ roster, invokeOp, getOp, cancelOp, listDocs, events });
    }),
  );
}
