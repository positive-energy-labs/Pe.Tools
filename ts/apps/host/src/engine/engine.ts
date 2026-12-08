import { createHash, randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join, normalize } from "node:path";
import {
  Cause,
  Clock,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FiberSet,
  Option,
  Result,
  Schedule,
  Schema,
  Semaphore,
  Scope,
  Stream,
} from "effect";
import {
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { RpcClientError } from "effect/rpc";
import { canonicalRouteInput } from "@pe/agent-contracts";
import {
  SessionRef,
  resolveLaneChoice,
  laneNeedAct,
  sessionLaneEngine,
  type AgentHandle,
  type Lane,
  type LaneNeed,
  type LaneId,
  type LaneIdentity,
  type Lanes,
  type Model,
  type AssetPort,
  AssetRef,
  type ComposerCommands,
  type MessageDraft,
  type LaneChoice,
  type Outcome,
  type RunRef,
  type RunningAttempt,
  type SendOutcome,
  type SessionRow,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import {
  awaitingProviderProbe,
  laneState,
  refusedLane,
  subscriptionSource,
  type AppliedLanes,
  type LaneRoute,
  type LaneResult,
  type EngineInstallation,
} from "./lanes.ts";
import {
  catalogModelForAudit,
  makeEngineDiagnostics,
  unknownEvidence,
  versionEvidence,
  type DiagnosticReason,
  type FrameSink,
  type SavedSetupEvidence,
  type SendSink,
} from "./diagnostic.ts";
import type { GatewayReading } from "./gateway-models.ts";
import { connectT3 } from "./rpc.ts";
import { providerRuntime } from "./provider-wire.ts";
import { BindingProjection, makeBindingFeed } from "./binding-feed.ts";
import type { RunBindingFeed } from "./run-binding.ts";
import { startSidecar } from "./sidecar.ts";
import { LocalBrowserSend, type RunRegistry } from "../run-registry.ts";
import { InvalidRead } from "@pe/host-internal/read-errors";
import { historicalLane, sessionRows, ThreadView, type ViewChange } from "./view.ts";
import { pictureReader } from "./picture.ts";
import * as Wire from "./wire.ts";
import { deliveryReceipts, missingFile } from "./delivery-receipts.ts";

export interface EngineOptions {
  readonly browserPolicy?: "disable-browser";
  readonly browserSend?: Pick<
    RunRegistry["Service"],
    "allowBrowserMessage" | "revokeBrowserMessage"
  >;
  readonly baseDir: string;
  readonly receiptRoot: import("@pe/host-contracts/kinds").StateDirectory;
  readonly workspaceRoot: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly defaultChoice?: LaneChoice;
  readonly readDefault?: () => import("@pe/host-contracts/kinds").StateRead<LaneChoice>;
  readonly saveDefault?: (choice: LaneChoice) => Effect.Effect<void, unknown>;
  readonly lanes: AppliedLanes;
  readonly programInstallation?: (name: LaneIdentity["engine"]) => EngineInstallation;
  readonly gatewayReading?: (address: string) => GatewayReading | undefined;
  readonly retiredLanes?: readonly LaneIdentity[];
  readonly diagnosticSecrets?: () => Iterable<string>;
  readonly savedSetupEvidence?: (entry: LaneRoute) => Effect.Effect<SavedSetupEvidence>;
  readonly recordFrame?: FrameSink;
  readonly payerRecord?: SendSink;
  readonly closeBrowser?: (thread: string) => Effect.Effect<boolean, unknown>;
  readonly bindRuns?: (feed: RunBindingFeed) => Effect.Effect<
    {
      closePeRunAuthority(ref: RunRef): Effect.Effect<void>;
    },
    never,
    Scope.Scope
  >;
}

type Observed<T> = (value: T | { readonly error: string }) => void;
type SessionUpdate =
  | { readonly snapshot: SessionView }
  | { readonly missing: true }
  | Extract<ViewChange, { kind: "item" }>;

const ok = <A>(value: A): Outcome<A> => ({ ok: true, value });
const refuse = (refusal: Extract<Outcome<never>, { ok: false }>["refusal"], detail: string) =>
  ({ ok: false, refusal, detail }) as const;
const samePath = (left: string, right: string) => {
  const path = (value: string) =>
    process.platform === "win32" ? normalize(value).toLowerCase() : normalize(value);
  return path(left) === path(right);
};
const stableId = (...parts: string[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const wireJson = Schema.decodeUnknownEffect(Schema.Json);
const waitBeforeRetry = Effect.sleep("750 millis");
const creation = { createdBy: "user", creationSource: "web" } as const;
const pendingAssetLifetime = 24 * 60 * 60 * 1000;
const maxStagedAssets = 1024;

class ModelCatalogEnded extends Schema.TaggedError<ModelCatalogEnded>()("ModelCatalogEnded", {}) {}
class ReloadProjection extends Schema.TaggedError<ReloadProjection>()("ReloadProjection", {}) {}
const retrySendWatch = (error: unknown) => {
  if (error instanceof ReloadProjection || Cause.isTimeoutError(error)) return true;
  if (!(error instanceof RpcClientError.RpcClientError)) return false;
  const { reason } = error;
  switch (reason._tag) {
    case "SocketOpenError":
    case "SocketReadError":
    case "SocketWriteError":
      return true;
    case "SocketCloseError":
      return [1001, 1005, 1006, 1011, 1012, 1013, 1014].includes(reason.code);
    default:
      return false;
  }
};
const sendWatchBackoff = Schedule.exponential("750 millis").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);
class RosterUnavailable extends Schema.TaggedError<RosterUnavailable>()("RosterUnavailable", {
  reason: Schema.Literals(["read", "ended"]),
}) {}
// Only these host decisions prove that a pending receipt can be forgotten.
type PreDispatchRefusal =
  | {
      kind: "target-busy" | "target-changed" | "target-not-interruptible";
      outcome: Outcome<never>;
    }
  | { kind: "setup-unavailable" }
  | { kind: "browser-grant-refused" };
const receiptDisposition = {
  "target-busy": "clear",
  "target-changed": "clear",
  "target-not-interruptible": "clear",
  "setup-unavailable": "clear",
  "browser-grant-refused": "clear",
} satisfies Record<PreDispatchRefusal["kind"], "clear" | "keep">;
type TargetRefusal = Extract<PreDispatchRefusal, { outcome: Outcome<never> }>;

class BrowserGrantRefused extends Schema.TaggedError<BrowserGrantRefused>()(
  "BrowserGrantRefused",
  {},
) {}

class PreDispatchStopped extends Schema.TaggedError<PreDispatchStopped>()(
  "PreDispatchStopped",
  {},
) {}

class PayerRecordUnavailable extends Schema.TaggedError<PayerRecordUnavailable>()(
  "PayerRecordUnavailable",
  {},
) {}
const payerRecordRefusal =
  "Pea could not write the payer record. The message was not sent. Try again.";

class ActUnavailable extends Schema.TaggedError<ActUnavailable>()("ActUnavailable", {
  refusal: Schema.Literals(["missing", "refused", "unavailable"]),
  detail: Schema.String,
}) {}
const errorChain = Schema.Struct({
  _tag: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(
    Schema.Struct({
      name: Schema.optionalKey(Schema.String),
      cause: Schema.optionalKey(Schema.Struct({ name: Schema.optionalKey(Schema.String) })),
    }),
  ),
});
const readFailure = (error: unknown) => {
  const result = Schema.decodeUnknownOption(errorChain)(error);
  if (
    result._tag === "Some" &&
    (result.value.cause?.name === "ProjectionStoreThreadNotFoundError" ||
      result.value.cause?.cause?.name === "ProjectionStoreThreadNotFoundError")
  )
    return new ActUnavailable({ refusal: "missing", detail: "The session does not exist" });
  return new ActUnavailable({ refusal: "unavailable", detail: "Pea could not read this chat." });
};
const rejectedCommand = Schema.is(
  Schema.Struct({ _tag: Schema.Literal("OrchestrationV2DispatchCommandError") }),
);
const commandFailure = (error: unknown) => {
  if (rejectedCommand(error))
    return new ActUnavailable({
      refusal: "refused",
      detail: "Pea could not apply that change. Check the chat and try again.",
    });
  return new ActUnavailable({
    refusal: "unavailable",
    detail: "Pea did not confirm that change. Check the chat before trying again.",
  });
};

export const openEngine = Effect.fn("T3Engine.open")(function* (options: EngineOptions) {
  const sidecar = yield* startSidecar(options.baseDir, options.env, options.browserPolicy);
  return yield* openEngineOnSidecar(options, sidecar);
});

const openEngineOnSidecar = Effect.fn("T3Engine.openOnSidecar")(function* (
  options: EngineOptions,
  sidecar: Effect.Success<ReturnType<typeof startSidecar>>,
) {
  const diagnostics = makeEngineDiagnostics(
    () => [...(options.diagnosticSecrets?.() ?? [])],
    options.payerRecord,
  );
  const rpc = yield* connectT3(sidecar, options.recordFrame, diagnostics);
  const engineScope = yield* Effect.scope;
  const observers = yield* FiberSet.make();
  const observe = yield* FiberSet.runtime(observers)();
  const { bindRuns } = options;
  const binding = bindRuns ? makeBindingFeed() : undefined;
  const authority = binding && bindRuns ? yield* bindRuns(binding.feed) : undefined;
  // Only active work needs an authority feed. A settled watcher can be evicted to admit new work.
  const boundThreads = new Map<SessionRef, { active: boolean; release(): void }>();
  const watchBinding = (ref: SessionRef, isActive: boolean) => {
    if (!binding) return;
    const existing = boundThreads.get(ref);
    if (existing) {
      existing.active = isActive;
      return;
    }
    if (!isActive) return;
    if (boundThreads.size >= 64) {
      const evict = [...boundThreads].find(([, observer]) => !observer.active);
      if (!evict) return;
      evict[1].release();
      boundThreads.delete(evict[0]);
    }
    let afterSequence: number | undefined;
    const projection = new BindingProjection(
      ref,
      binding.publish,
      (childId, parent, childActive) => {
        binding.publish({ kind: "thread-lineage", thread: childId, parent });
        watchBinding(childId, childActive);
      },
    );
    const run = Effect.gen(function* () {
      yield* rpc["orchestration.subscribeThread"]({
        threadId: ref,
        ...(afterSequence === undefined ? {} : { afterSequence }),
      }).pipe(
        Stream.runForEach(
          Effect.fn("T3Engine.bindingFrame")(function* (frame) {
            if (frame.kind === "snapshot") {
              projection.load(frame.projection);
              afterSequence = frame.snapshotSequence;
            } else if (
              frame.kind === "event" &&
              (afterSequence === undefined || frame.sequence > afterSequence)
            ) {
              yield* projection.apply(frame.event);
              afterSequence = frame.sequence;
            }
          }),
        ),
      );
    });
    const fiber = observe(
      run.pipe(
        Effect.catchTag("SchemaError", () =>
          Effect.sync(() => {
            afterSequence = undefined;
          }),
        ),
        Effect.ignore,
        Effect.andThen(waitBeforeRetry),
        Effect.forever,
      ),
    );
    boundThreads.set(ref, {
      active: isActive,
      release: () => {
        fiber.interruptUnsafe();
      },
    });
  };
  const threads = new Map<SessionRef, typeof Wire.ShellThread.Type>();
  const projects = new Map<string, typeof Wire.Project.Type>();
  const workspaceProject = () =>
    [...projects.values()].find(({ workspaceRoot }) =>
      samePath(workspaceRoot, options.workspaceRoot),
    );
  const rememberProject = (project: typeof Wire.Project.Type) => {
    const current = projects.get(project.id);
    if (current && DateTime.isGreaterThan(current.updatedAt, project.updatedAt)) return;
    projects.set(project.id, project);
  };
  const rosterObservers = new Set<Observed<readonly SessionRow[]>>();
  const parentTitleObservers = new Set<() => void>();
  const parentTitleOf = ({ parent }: ThreadView) =>
    parent ? threads.get(parent)?.title : undefined;
  const clock = yield* Clock.clockWith(Effect.succeed);
  let shellSequence: number | undefined;
  let archiveSequence = -1;
  let rosterReady = false;
  let cancelWake: (() => void) | undefined;
  // Rows are read only once the handle is built, after `sessionLane` below is defined.
  const roster = () =>
    sessionRows(threads, clock.currentTimeMillisUnsafe(), (id) =>
      sessionLaneEngine(sessionLane(id)),
    );
  const broadcast = () => {
    for (const update of parentTitleObservers) update();
    cancelWake?.();
    cancelWake = undefined;
    if (!rosterReady || !rosterObservers.size) return;
    const rows = roster();
    for (const emit of rosterObservers) emit(rows);
    scheduleWake(rows);
  };
  const scheduleWake = (rows: readonly SessionRow[]) => {
    if (cancelWake) return;
    const wakeAt = rows.reduce(
      (first, row) =>
        row.snoozedUntil ? Math.min(first, DateTime.toEpochMillis(row.snoozedUntil)) : first,
      Infinity,
    );
    if (!Number.isFinite(wakeAt)) return;
    const fiber = observe(
      Effect.sleep(Math.max(1, wakeAt - clock.currentTimeMillisUnsafe())).pipe(
        Effect.andThen(
          Effect.sync(() => {
            cancelWake = undefined;
            broadcast();
          }),
        ),
      ),
    );
    cancelWake = () => fiber.interruptUnsafe();
  };
  const readArchive = () =>
    rpc["orchestration.getArchivedShellSnapshot"]().pipe(
      Effect.timeout("10 seconds"),
      Effect.mapError(() => new RosterUnavailable({ reason: "read" })),
    );
  const applyShell = Effect.fn("T3Engine.applyShell")(function* (
    frame: typeof Wire.ShellFrame.Type,
  ) {
    if (frame.kind === "snapshot") {
      // Repository enrichment is a partial snapshot and carries no roster.
      if (frame.resolvedRepositoryIdentityRoots !== undefined) return;
      const archive = yield* readArchive();
      threads.clear();
      projects.clear();
      for (const item of [...frame.snapshot.threads, ...archive.threads])
        threads.set(item.id, item);
      for (const project of frame.snapshot.projects) projects.set(project.id, project);
      shellSequence = frame.snapshot.snapshotSequence;
      archiveSequence = archive.snapshotSequence;
      rosterReady = true;
      broadcast();
    } else if (frame.kind !== "synchronized") {
      if (shellSequence !== undefined && frame.sequence < shellSequence) return;
      shellSequence = frame.sequence;
      switch (frame.kind) {
        case "thread.updated":
          if (frame.sequence <= archiveSequence && threads.get(frame.thread.id)?.archivedAt != null)
            break;
          threads.set(frame.thread.id, frame.thread);
          broadcast();
          break;
        case "thread.removed": {
          // T3's active feed reports an archive or archived-row change as a removal.
          const archive = yield* readArchive();
          threads.delete(frame.threadId);
          for (const [id, thread] of threads) if (thread.archivedAt !== null) threads.delete(id);
          for (const thread of archive.threads) threads.set(thread.id, thread);
          archiveSequence = archive.snapshotSequence;
          broadcast();
          break;
        }
        case "project.updated":
          rememberProject(frame.project);
          break;
        case "project.removed":
          projects.delete(frame.projectId);
          break;
      }
    }
  });
  const isTurnCommand = Schema.is(Schema.Struct({ type: Schema.Literal("message.dispatch") }));
  const dispatchCommand = (command: Schema.Json) =>
    isTurnCommand(command)
      ? Effect.die(new Error("Turn dispatch requires payer evidence."))
      : rpc["orchestration.dispatchCommand"](command).pipe(Effect.timeout("12 seconds"));
  const dispatch = (command: Schema.Json) =>
    dispatchCommand(command).pipe(Effect.mapError(commandFailure));
  const organize = Effect.fn("T3Engine.organize")(function* ({
    session,
    act,
  }: Parameters<AgentHandle["organize"]>[0]) {
    if (act.kind === "resumeQueue") {
      const state = yield* view(session);
      if (!state.snapshot(sidecar.environment).resumeQueue)
        return refuse("stale", "The queue is no longer paused.");
      const entry = byInstance(state.modelSelection.instanceId);
      if (!entry)
        return refuse(
          "refused",
          "This chat’s setup is unavailable. Your messages are still queued.",
        );
      const catalog = yield* readLanes(state.queueContinuation ? entry.instanceId : undefined);
      const choice = storedChoice(state, entry);
      const checked = checkModel(
        catalog,
        resolveLaneChoice(catalog.lanes, choice)?.choice ?? choice,
      );
      if (!byInstance(entry.instanceId) || checked.problem)
        return refuse(
          "refused",
          "This chat’s setup is unavailable. Your messages are still queued." +
            (checked.problem ? ` ${checked.problem}` : ""),
        );
      if (state.queueContinuation) {
        const messageId = stableId("resume-queue", session, state.queueContinuation);
        const continuation = yield* dispatchTurn(
          {
            type: "message.dispatch",
            threadId: session,
            commandId: randomUUID(),
            messageId,
            ...creation,
            text: "",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            manualContinuationOfRunId: state.queueContinuation,
          },
          {
            entry,
            sessionId: session,
            messageId,
            delivery: "resume",
            model: catalogModelForAudit(
              choice.model,
              checked.model ? [checked.model] : [],
              options.diagnosticSecrets?.(),
            ),
          },
        ).pipe(Effect.result);
        if (Result.isFailure(continuation)) {
          if (continuation.failure instanceof PayerRecordUnavailable)
            return refuse("unavailable", payerRecordRefusal);
          return yield* commandFailure(continuation.failure);
        }
        watchBinding(session, true);
      }
    }
    const base = { threadId: session, commandId: randomUUID() };
    const command = (() => {
      switch (act.kind) {
        case "pin":
          return { type: "thread.pin" };
        case "unpin":
          return { type: "thread.unpin" };
        case "settle":
          return { type: "thread.settle" };
        case "unsettle":
          return { type: "thread.unsettle", reason: "user" };
        case "snooze":
          return { type: "thread.snooze", snoozedUntil: DateTime.formatIso(act.until) };
        case "unsnooze":
          return { type: "thread.unsnooze", reason: "user" };
        case "rename":
          return { type: "thread.metadata.update", title: act.title };
        case "resumeQueue":
          return { type: "queue.resume" };
        case "autoSettle":
          return { type: "thread.auto-settle.set", enabled: act.enabled };
        case "archive":
          return { type: "thread.archive" };
        case "restore":
          return { type: "thread.unarchive" };
      }
    })();
    yield* dispatch(yield* wireJson({ ...base, ...command }));
    if (act.kind === "archive" && options.closeBrowser) yield* options.closeBrowser(session);
    return ok(null);
  });
  const refusedRequests = new Map<SessionRef, string>();
  const requestRefusal = Effect.fn("T3Engine.refuseRequest")(function* (
    session: SessionRef,
    request: Pick<typeof Wire.RuntimeRequest.Type, "kind" | "id">,
  ) {
    if (
      refusedRequests.get(session) === request.id ||
      request.kind === "dynamic_tool_call" ||
      request.kind === "auth_refresh"
    )
      return;
    const base = {
      commandId: stableId("refuse", session, request.id),
      threadId: session,
      requestId: request.id,
    };
    yield* dispatch({
      ...base,
      type: "runtime-request.respond",
      decision: request.kind === "user_input" ? "cancel" : "decline",
      feedback: "Pea cannot ask the person here. Stop and explain what blocks you.",
    }).pipe(
      Effect.tap(() => Effect.sync(() => void refusedRequests.set(session, request.id))),
      Effect.ignore,
    );
  });
  const consumeShell = Effect.fn("T3Engine.consumeRoster")(function* (
    frame: typeof Wire.ShellFrame.Type,
  ) {
    yield* applyShell(frame);
    if (frame.kind === "thread.removed") refusedRequests.delete(frame.threadId);
    if (frame.kind === "snapshot" && frame.resolvedRepositoryIdentityRoots === undefined)
      for (const session of refusedRequests.keys())
        if (!threads.has(session)) refusedRequests.delete(session);
    const changed =
      frame.kind === "snapshot"
        ? frame.snapshot.threads
        : frame.kind === "thread.updated"
          ? [frame.thread]
          : [];
    for (const thread of changed) {
      if (threads.get(thread.id) !== thread) continue;
      watchBinding(
        thread.id,
        thread.activeRunId !== null || !!thread.pendingBackgroundTasks?.length,
      );
      if (thread.pendingRuntimeRequest)
        yield* requestRefusal(thread.id, thread.pendingRuntimeRequest);
      else refusedRequests.delete(thread.id);
    }
  });
  const firstShell = yield* rpc["orchestration.subscribeShell"]({}).pipe(
    Stream.runHead,
    Effect.timeout("10 seconds"),
    Effect.mapError(() => new RosterUnavailable({ reason: "read" })),
  );
  if (
    firstShell._tag === "None" ||
    firstShell.value.kind !== "snapshot" ||
    firstShell.value.resolvedRepositoryIdentityRoots !== undefined
  )
    return yield* new RosterUnavailable({ reason: "ended" });
  yield* consumeShell(firstShell.value);

  yield* Effect.suspend(() =>
    rpc["orchestration.subscribeShell"](
      shellSequence === undefined ? {} : { afterSequence: shellSequence },
    ).pipe(Stream.runForEach(consumeShell)),
  ).pipe(
    Effect.catch(() =>
      Effect.sync(() => {
        rosterReady = false;
        cancelWake?.();
        cancelWake = undefined;
        shellSequence = undefined;
        for (const emit of rosterObservers) emit({ error: "The session roster is unavailable" });
      }),
    ),
    Effect.andThen(waitBeforeRetry),
    Effect.forever,
    Effect.forkScoped,
  );

  const readProjection = (threadId: SessionRef) =>
    rpc["orchestration.getThreadProjection"]({ threadId }).pipe(Effect.timeout("10 seconds"));
  const projection = (threadId: SessionRef) =>
    readProjection(threadId).pipe(Effect.mapError(readFailure));
  const readPicture = pictureReader(options.baseDir);
  const view = (ref: SessionRef) =>
    projection(ref).pipe(Effect.map((state) => new ThreadView(state)));
  const chatActs = new Set<SessionRef>();
  // The pin cannot condition Stop or restart on an attempt. Only one Pea act may
  // cross from a chat's current reading into engine dispatch at a time.
  const withChatAct = <A, E>(session: SessionRef, work: Effect.Effect<A, E>) =>
    Effect.suspend<A | ReturnType<typeof refuse>, E, never>(() => {
      if (chatActs.has(session))
        return Effect.succeed(
          refuse("refused", "Another chat action is still finishing. Try again."),
        );
      chatActs.add(session);
      return work.pipe(Effect.ensuring(Effect.sync(() => chatActs.delete(session))));
    });
  const checkAttempt = (
    session: SessionRef,
    state: ThreadView | undefined,
    target: RunningAttempt | undefined,
  ) => {
    const run = state?.activeRun;
    if (
      target
        ? target.run.thread !== session ||
          target.run.turn !== run?.id ||
          target.attempt !== run.activeAttemptId
        : run !== undefined
    )
      return refuse("stale", "Pea’s turn changed. Try again from the current chat.");
  };
  const stagedAssets = new Map<
    typeof AssetRef.Type,
    { attachment: typeof Wire.Attachment.Type; expiresAt: number }
  >();
  // T3 0.1.13 stores pending uploads as <attachmentId>.<extension> in userdata/attachments.
  // There is no pending-upload read RPC. Use the id from staging, since names can repeat.
  const stagedFiles = () =>
    Effect.tryPromise(() =>
      readdir(join(options.baseDir, "userdata", "attachments"), { withFileTypes: true }).catch(
        (error: unknown) => {
          if (missingFile(error)) return [];
          throw error;
        },
      ),
    ).pipe(
      Effect.map(
        (files) =>
          new Set(
            files
              .filter((file) => file.isFile())
              .map(({ name }) => name.slice(0, name.lastIndexOf("."))),
          ),
      ),
    );
  const missingAttachments = (refs: readonly (typeof AssetRef.Type)[]) =>
    ({
      ok: false,
      refusal: "missing",
      detail: "Remove the unavailable files or add them again.",
      missingAttachments: refs,
    }) as const;
  const stage = Effect.fn("T3Engine.stageAsset")(function* (
    input: Parameters<AssetPort["stage"]>[0],
  ) {
    const name = input.name.trim();
    const mimeType = input.mimeType.trim().toLowerCase();
    const image = PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES.find((type) => type === mimeType);
    const sizeBytes = input.bytes.byteLength;
    const maxBytes = image ? PROVIDER_SEND_TURN_MAX_IMAGE_BYTES : PROVIDER_SEND_TURN_MAX_FILE_BYTES;
    if (!name || name.length > 255 || !mimeType || mimeType.length > 100)
      return refuse("refused", "The attachment needs a valid name and MIME type");
    if (sizeBytes === 0 || sizeBytes > maxBytes)
      return refuse("refused", "The attachment is empty or exceeds T3's size limit");
    const type = image ? "image" : "file";
    const created = yield* rpc["attachments.createUploadUrl"](
      image
        ? { type: "image", name, mimeType: image, sizeBytes }
        : { type: "file", name, mimeType, sizeBytes },
    ).pipe(Effect.timeout("10 seconds"));
    const { relativeUrl } = created;
    const attachmentId = AssetRef.make(created.attachmentId);
    const upload = HttpClientRequest.post(sidecar.origin + relativeUrl).pipe(
      HttpClientRequest.bodyUint8Array(input.bytes, "application/octet-stream"),
    );
    yield* HttpClient.execute(upload).pipe(
      Effect.filterOrFail(
        (response) => response.status === 204,
        () => new ActUnavailable({ refusal: "refused", detail: "T3 refused the attachment bytes" }),
      ),
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.timeout("30 seconds"),
      Effect.onExit((exit) =>
        exit._tag === "Success"
          ? Effect.void
          : rpc["attachments.delete"]({ attachmentId }).pipe(
              Effect.timeout("5 seconds"),
              Effect.ignore,
            ),
      ),
    );
    const expiresAt = (yield* Clock.currentTimeMillis) + pendingAssetLifetime;
    if (stagedAssets.size >= maxStagedAssets) {
      const oldest = stagedAssets.keys().next();
      if (!oldest.done) stagedAssets.delete(oldest.value);
    }
    stagedAssets.set(attachmentId, {
      attachment: { id: attachmentId, type, name, mimeType, sizeBytes },
      expiresAt,
    });
    return ok(attachmentId);
  });

  const prepareMessage = Effect.fn("T3Engine.prepareMessage")(function* (
    input: MessageDraft,
    messageId: string,
    state?: ThreadView,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const available = input.attachments.length ? state?.attachmentIndex() : undefined;
    const files = input.attachments.some((ref) => stagedAssets.has(ref) && !available?.has(ref))
      ? yield* stagedFiles()
      : undefined;
    const attachments: (typeof Wire.Attachment.Type)[] = [];
    const missing: (typeof AssetRef.Type)[] = [];
    for (const ref of input.attachments) {
      const staged = stagedAssets.get(ref);
      if (staged && staged.expiresAt <= now) stagedAssets.delete(ref);
      const attachment =
        available?.get(ref) ??
        (staged && staged.expiresAt > now && files?.has(ref) ? staged.attachment : undefined);
      if (attachment) attachments.push(attachment);
      else missing.push(ref);
    }
    if (missing.length) return { missingAttachments: missing };
    const { skill, viewer, ...context } = input.context;
    const invokedSkill = skill && /^\/(\S+)/.exec(input.text.trimStart())?.[1] === skill;
    const hasMentions = Boolean(context.mentions?.length);
    const hasContext = Object.values(context).some((entries) => entries.length > 0);
    const text = invokedSkill
      ? input.text.replace(/^(\s*)\//, "$1$$")
      : input.text.trim()
        ? input.text
        : attachments.length
          ? "See attached files."
          : hasContext
            ? "See Pea context."
            : "";
    if (!text)
      return yield* new ActUnavailable({ refusal: "refused", detail: "The message is empty" });
    // T3 replaces pending IDs when it claims an upload. Keep the Pe refs with the ordered draft.
    const record = yield* Schema.encodeEffect(Wire.ContextRecord)({
      kind: "pea-context",
      version: 1,
      contextId: messageId,
      label: "Pea context",
      payload: {
        ...context,
        ...(viewer && { viewer }),
        ...(invokedSkill ? { skill } : {}),
        assetRefs: input.attachments,
      },
    });
    if (hasMentions && JSON.stringify(record.payload).length > 64_000)
      return yield* new ActUnavailable({
        refusal: "refused",
        detail: "The mentioned context exceeds the message limit",
      });
    // T3 expands the referenced record for the model. The Pe view restores the human's draft.
    const messageText = hasMentions
      ? [input.text.trim() ? text : "", Wire.contextReference(messageId)]
          .filter(Boolean)
          .join("\n\n")
      : text;
    const providerText = viewer ? `${messageText}\n\n${Wire.viewerNote(viewer)}` : messageText;
    return { text: providerText, attachments, context: { version: 1, records: [record] } };
  });
  const observeSession = (session: SessionRef, emit: Observed<SessionUpdate>) => {
    let current: ThreadView | undefined;
    let parentTitle: string | undefined;
    const publish = (view: ThreadView) => {
      parentTitle = parentTitleOf(view);
      emit({
        snapshot: snapshotOf(view, parentTitle),
      });
    };
    const parentTitleChanged = () => {
      if (current && parentTitleOf(current) !== parentTitle) publish(current);
    };
    parentTitleObservers.add(parentTitleChanged);
    const membershipChanged = (changed: ReadonlySet<string>) => {
      if (current && changed.has(current.modelSelection.instanceId)) publish(current);
    };
    membershipObservers.add(membershipChanged);
    let afterSequence: number | undefined;
    const watching = Effect.gen(function* () {
      // A link can arrive before the shell update for a newly created thread.
      if (!threads.has(session)) yield* projection(session);
      yield* rpc["orchestration.subscribeThread"]({
        threadId: session,
        ...(afterSequence !== undefined ? { afterSequence } : {}),
      }).pipe(
        Stream.mapError(readFailure),
        Stream.runForEach(
          Effect.fnUntraced(function* (frame) {
            if (frame.kind === "synchronized") return;
            if (frame.kind === "snapshot") {
              current = new ThreadView(frame.projection, readPicture);
              afterSequence = frame.snapshotSequence;
              publish(current);
              return;
            }
            if (afterSequence !== undefined && frame.sequence <= afterSequence) return;
            if (!current) return yield* new ReloadProjection();
            const change = yield* current
              .apply(frame.event)
              .pipe(Effect.mapError(() => new ReloadProjection()));
            if (change === "refetch") return yield* new ReloadProjection();
            afterSequence = frame.sequence;
            if (change.kind === "item") emit(change);
            if (change.kind === "refresh") publish(current);
          }),
        ),
      );
    });
    const fiber = observe(
      watching.pipe(
        Effect.catchTag("ReloadProjection", () =>
          Effect.sync(() => {
            afterSequence = undefined;
          }),
        ),
        Effect.catch((error) =>
          error.refusal === "missing"
            ? Effect.fail(error)
            : Effect.sync(() => emit({ error: "The session reading is unavailable" })).pipe(
                Effect.andThen(waitBeforeRetry),
              ),
        ),
        Effect.forever,
        Effect.catch(() =>
          Effect.sync(() => {
            current = undefined;
            emit({ missing: true });
          }),
        ),
      ),
    );
    return () => {
      parentTitleObservers.delete(parentTitleChanged);
      membershipObservers.delete(membershipChanged);
      fiber.interruptUnsafe();
    };
  };

  let routes = options.lanes;
  const membershipObservers = new Set<(changed: ReadonlySet<string>) => void>();
  const identities = new Map<string, LaneIdentity>(
    options.retiredLanes?.map((lane) => [lane.id, lane]),
  );
  const sessionLane = (id: string) => {
    const route = byInstance(id)?.lane;
    const retired = identities.get(id);
    return route
      ? { kind: "live" as const, ...route }
      : retired
        ? { kind: "retired" as const, ...retired }
        : historicalLane(id);
  };
  const snapshotOf = (view: ThreadView, title?: string) =>
    view.snapshot(sidecar.environment, title, sessionLane(view.modelSelection.instanceId));
  // A refusal's words, never a lane's: the web names the chat's setup from its own table.
  const retired = (id: string) =>
    identities.get(id)?.pays === "firm-key" || identities.get(id)?.via.kind === "gateway"
      ? "This chat's setup is no longer available. Choose a setup for a new chat."
      : "This chat's setup is no longer available. Start a new chat to continue.";
  const byLane = (id: LaneId | undefined) => routes.find(({ lane }) => lane.id === id);
  function byInstance(id: string) {
    return routes.find(({ instanceId }) => instanceId === id);
  }
  const sendingOn = new Map<SessionRef, LaneId>();
  let defaultChoice = options.defaultChoice;
  const defaultWrites = yield* Semaphore.make(1);
  let sendOrder = 0;
  type Membership = {
    scope: Scope.Closeable;
    probe: "initial" | "queued" | "running" | "settled" | "failed";
    probeGeneration: number;
    lastReport?: ProviderRow;
    reportOrder: number;
    programReports: Map<string, number>;
    report?: (row: ProviderRow) => void;
    work?: Fiber.Fiber<ProviderRow, ActUnavailable>;
    invalidated: number;
    result?: { order: number; result: LaneResult };
    logged?: { state: Lane["state"]["is"]; cause?: LaneNeed; version?: string };
  };
  const memberships = new Map<LaneId, Membership>();
  const admit = (entry: LaneRoute) => {
    identities.set(entry.instanceId, entry.lane);
    memberships.set(entry.instanceId, {
      scope: Scope.forkUnsafe(engineScope),
      probe: "initial",
      probeGeneration: 0,
      invalidated: sendOrder,
      reportOrder: 0,
      programReports: new Map(),
    });
  };
  for (const entry of routes) admit(entry);
  const invalidate = (life: Membership) => {
    life.invalidated = sendOrder;
    delete life.result;
  };
  const rowAt = (rows: typeof Wire.Providers.Type | undefined, id: string) =>
    rows?.find(({ instanceId }) => instanceId === id);
  type ProviderRow = (typeof Wire.Providers.Type)[number];
  let reportOrder = 0;
  const programReportKey = (row: ProviderRow) =>
    JSON.stringify([row.checkedAt, row.installed, row.installedVersion ?? row.version]);
  const probeReportKey = (row: ProviderRow) =>
    JSON.stringify([programReportKey(row), row.enabled, row.availability, row.auth]);
  // Full frames repeat prior observations. Keep a short replay window per setup.
  const rememberReport = (life: Membership, row: ProviderRow) => {
    if (awaitingProviderProbe(row)) return row;
    const key = programReportKey(row);
    const known = life.programReports.get(key);
    if (
      row.checkedAt &&
      known !== undefined &&
      life.lastReport &&
      programReportKey(life.lastReport) !== key
    )
      return life.lastReport;
    if (known === undefined || (life.lastReport && programReportKey(life.lastReport) !== key)) {
      life.programReports.set(key, reportOrder);
      const oldest = life.programReports.keys().next();
      if (life.programReports.size > 8 && !oldest.done) life.programReports.delete(oldest.value);
    }
    if (!life.lastReport || probeReportKey(life.lastReport) !== probeReportKey(row))
      life.reportOrder = reportOrder;
    life.lastReport = row;
    return row;
  };
  const installationReports = new Map<
    LaneIdentity["engine"],
    { order: number; direct: boolean; reading: EngineInstallation }
  >();
  const settledRow = (rows: typeof Wire.Providers.Type | undefined, id: string) => {
    const row = rowAt(rows, id);
    return row && !awaitingProviderProbe(row) ? row : undefined;
  };
  const installationRow = (rows: typeof Wire.Providers.Type | undefined, id: string) => {
    const row = settledRow(rows, id);
    return row?.enabled && row.installed !== undefined ? row : undefined;
  };
  const recordInstallationReports = (rows: typeof Wire.Providers.Type | undefined) => {
    if (options.programInstallation) return;
    for (const { instanceId, setupInstanceId, lane } of routes) {
      const row = installationRow(rows, instanceId);
      if (!row) continue;
      const order =
        memberships.get(instanceId)?.programReports.get(programReportKey(row)) ?? reportOrder;
      const direct = instanceId === setupInstanceId;
      const previous = installationReports.get(lane.engine);
      if (
        previous &&
        (order < previous.order || (order === previous.order && previous.direct && !direct))
      )
        continue;
      const version = versionEvidence(row.installedVersion ?? row.version);
      const reading: EngineInstallation = row.installed
        ? { state: "installed", ...(version ? { version } : {}) }
        : { state: "missing" };
      installationReports.set(lane.engine, { order, direct, reading });
    }
  };
  const installationFrom = (
    rows: typeof Wire.Providers.Type | undefined,
    name: LaneIdentity["engine"],
  ): EngineInstallation => {
    if (options.programInstallation) return options.programInstallation(name);
    const eligible = routes.filter(({ lane }) => lane.engine === name);
    const report = installationReports.get(name);
    // Retiring the setup that reported the version does not remove the executable.
    if (report && eligible.some(({ instanceId }) => installationRow(rows, instanceId)))
      return report.reading;
    const waiting = eligible.some(({ instanceId }) => {
      const probe = memberships.get(instanceId)?.probe;
      return probe === "initial" || probe === "queued" || probe === "running";
    });
    return { state: waiting ? "checking" : "unchecked" };
  };
  const providerReport = (rows: typeof Wire.Providers.Type | undefined, entry: LaneRoute) => {
    const id = entry.instanceId;
    const row = rows?.find(({ instanceId }) => instanceId === id);
    const source = subscriptionSource(entry, routes);
    const account =
      entry.lane.pays === "subscription"
        ? source
          ? settledRow(rows, source)?.auth
          : undefined
        : row?.auth;
    return row && JSON.stringify([row.enabled, account?.status, account?.type, account?.label]);
  };
  const rawCatalog = () =>
    rpc.subscribeServerConfig({ workspaceSnapshotsOnDemand: true }).pipe(
      Stream.filterMap((frame) => {
        const providers =
          frame.type === "snapshot"
            ? frame.config.providers
            : frame.type === "providerStatuses"
              ? frame.payload.providers
              : undefined;
        return providers ? Result.succeed(providers) : Result.failVoid;
      }),
    );
  const projectLanes = (
    providers: typeof Wire.Providers.Type | undefined,
    includeHiddenOptions = false,
    quotaRecovery?: LaneId,
  ): Lanes => {
    const rows = new Map(providers?.map((row) => [row.instanceId, row]));
    const pending = (id: LaneId) => {
      const probe = memberships.get(id)?.probe;
      return (
        probe === "queued" ||
        probe === "running" ||
        (probe === "initial" && !settledRow(providers, id))
      );
    };
    const lanes = routes.map((entry) => {
      const provider = rows.get(entry.instanceId);
      const life = memberships.get(entry.instanceId);
      const source = subscriptionSource(entry, routes);
      const result = life?.result?.result;
      const state = laneState(
        options.gatewayReading && entry.gatewayRoute
          ? { ...entry, reading: options.gatewayReading(entry.route.gateway) }
          : entry,
        provider,
        entry.instanceId === quotaRecovery &&
          result &&
          "is" in result &&
          result.why === "quota-exhausted"
          ? undefined
          : result,
        source ? settledRow(providers, source) : undefined,
        installationFrom(providers, entry.lane.engine),
        pending(entry.instanceId) ? "pending" : life?.probe === "failed" ? "failed" : "settled",
        source !== undefined && pending(source),
      );
      if (state.is === "ready" && !includeHiddenOptions) {
        const visible = ({ traits, ...model }: Model): Model => {
          const offered = traits?.filter(({ id }) => id.toLowerCase() !== "ultracode");
          return { ...model, ...(offered?.length ? { traits: offered } : {}) };
        };
        const [first, ...rest] = state.models;
        return {
          ...entry.lane,
          state: { is: "ready" as const, models: [visible(first), ...rest.map(visible)] as const },
        };
      }
      return { ...entry.lane, state };
    });
    // A withdrawn model may pick another model on its own setup. A withdrawn setup
    // must never silently pick another payer or route.
    const stored = options.readDefault?.();
    if (stored?.kind === "unavailable") return { lanes };
    const configured = stored?.kind === "ok" ? stored.value : defaultChoice;
    const first = configured
      ? lanes.find(({ id }) => id === configured.lane)
      : (lanes.find(({ state, via }) => state.is === "ready" && via.kind === "gateway") ??
        lanes.find(({ state }) => state.is === "ready"));
    const choice =
      (configured && resolveLaneChoice(lanes, configured)?.choice) ??
      (first?.state.is === "ready"
        ? { lane: first.id, model: first.state.models[0].model }
        : undefined);
    return { lanes, ...(choice ? { default: choice } : {}) };
  };

  type Evidence = typeof Wire.Providers.Type;
  const firstEvidence = yield* Deferred.make<void>();
  let evidence: Evidence | undefined;
  let laneReadFailed = false;
  const laneObservers = new Set<Observed<Lanes>>();
  const laneReading = () =>
    laneReadFailed ? { error: "Engine choices are unavailable." } : projectLanes(evidence);
  const lanesChanged = () => {
    const reading = laneReading();
    if ("lanes" in reading) {
      for (const lane of reading.lanes) {
        const life = memberships.get(lane.id);
        if (!life) continue;
        const entry = byLane(lane.id);
        const previous = life.logged;
        const state = lane.state.is;
        const cause = lane.state.is === "needs" ? lane.state.why : undefined;
        const program = installationFrom(evidence, lane.engine);
        const version = program.state === "installed" ? program.version : undefined;
        if (previous?.state === state && previous.cause === cause && previous.version === version)
          continue;
        life.logged = { state, cause, version };
        observe(
          diagnostics.event("setup-state", {
            setupId: lane.id,
            engine: lane.engine,
            payer: lane.pays,
            route: lane.via.kind,
            gatewayRef: entry?.gatewayRef,
            from: previous?.state,
            fromCause: previous?.cause,
            to: state,
            cause,
            version,
            programState: program.state,
          }),
        );
      }
    }
    for (const emit of laneObservers) emit(reading);
  };
  const refreshProvider = Effect.fn("T3Engine.refreshProvider")(function* (
    instanceId: string,
    afterCurrent = false,
  ) {
    const entry = byInstance(instanceId);
    const life = entry && memberships.get(entry.instanceId);
    if (!life) return;
    while (life.probe === "running" && life.work) {
      if (!afterCurrent) return yield* Fiber.join(life.work);
      yield* Fiber.await(life.work);
      if (memberships.get(entry.instanceId) !== life) return;
    }
    if (life.probe === "running") return;
    const generation = life.probeGeneration;
    const report = yield* Deferred.make<ProviderRow>();
    const before = reportOrder;
    life.probe = "running";
    lanesChanged();
    const unavailable = () =>
      new ActUnavailable({
        refusal: "unavailable",
        detail: "Pea could not refresh the engine status.",
      });
    const work = yield* rpc["server.refreshProviders"]({
      instanceId: ProviderInstanceId.make(instanceId),
      fresh: true,
      workspaceSnapshotsOnDemand: true,
    }).pipe(
      Effect.flatMap(({ providers }) => {
        if (life.probeGeneration !== generation) return Effect.fail(unavailable());
        // Only the stream publishes status. A partial reply can precede its completed report.
        const reply = settledRow(providers, instanceId);
        const accepts = (row: ProviderRow) =>
          life.reportOrder > before ||
          (reply && (!reply.checkedAt || probeReportKey(row) === probeReportKey(reply)));
        const published = settledRow(evidence, instanceId);
        if (published && accepts(published)) return Effect.succeed(reply ?? published);
        life.report = (row) => {
          if (accepts(row)) Deferred.doneUnsafe(report, Effect.succeed(reply ?? row));
        };
        return Deferred.await(report);
      }),
      Effect.timeout("30 seconds"),
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (memberships.get(entry.instanceId) !== life || life.probeGeneration !== generation)
            return;
          delete life.report;
          delete life.work;
          invalidate(life);
          life.probe = Exit.isSuccess(exit) ? "settled" : "failed";
          lanesChanged();
        }),
      ),
      Effect.mapError(unavailable),
      Effect.catchDefect(unavailable),
      Effect.forkIn(life.scope),
    );
    if (life.probe === "running" && life.probeGeneration === generation) life.work = work;
    const outcome = yield* Fiber.await(work);
    if (!Exit.hasInterrupts(outcome)) return yield* outcome;
  });
  const queueMissingProbe = (entry: LaneRoute, life: Membership) => {
    if (
      entry.missingKey ||
      entry.firmKeyUnreadable ||
      life.probe === "queued" ||
      life.probe === "running" ||
      life.probe === "failed"
    )
      return;
    life.probe = "queued";
    observe(refreshProvider(entry.instanceId).pipe(Effect.ignore));
  };
  observe(
    Effect.sleep("10 seconds").pipe(
      Effect.andThen(
        Effect.sync(() => {
          if (evidence) return;
          for (const life of memberships.values())
            if (life.probe === "initial") life.probe = "failed";
          lanesChanged();
        }),
      ),
    ),
  );
  observe(
    rawCatalog().pipe(
      Stream.concat(Stream.fail(new ModelCatalogEnded())),
      Stream.runForEach((incoming) =>
        Effect.gen(function* () {
          reportOrder++;
          const next = incoming.map((row) => {
            const entry = byInstance(row.instanceId);
            const life = entry && memberships.get(entry.instanceId);
            return life ? rememberReport(life, row) : row;
          });
          for (const row of next) {
            if (
              row.message &&
              byInstance(row.instanceId) &&
              !awaitingProviderProbe(row) &&
              evidence?.find((old) => old.instanceId === row.instanceId)?.message !== row.message
            )
              yield* diagnostics.event("provider-diagnostic", {
                setupId: row.instanceId,
                diagnostic: row.message,
              });
          }
          const previousInstallations = new Map(
            (["codex", "claude"] as const).map((name) => [
              name,
              JSON.stringify(installationFrom(evidence, name)),
            ]),
          );
          const previousEvidence = evidence;
          evidence = next;
          recordInstallationReports(next);
          laneReadFailed = false;
          for (const entry of routes) {
            const life = memberships.get(entry.instanceId);
            if (!life) continue;
            const previous = settledRow(previousEvidence, entry.instanceId);
            const current = settledRow(next, entry.instanceId);
            if (providerReport(previousEvidence, entry) !== providerReport(next, entry))
              invalidate(life);
            if (
              previousInstallations.get(entry.lane.engine) !==
              JSON.stringify(installationFrom(next, entry.lane.engine))
            )
              invalidate(life);
            if (current && (!previous || life.reportOrder === reportOrder)) {
              life.report?.(current);
              if (life.probe === "failed" || life.probe === "initial") life.probe = "settled";
            }
          }
          for (const entry of routes) {
            const life = memberships.get(entry.instanceId);
            if (life && !settledRow(next, entry.instanceId)) queueMissingProbe(entry, life);
          }
          Deferred.doneUnsafe(firstEvidence, Effect.void);
          lanesChanged();
        }),
      ),
      Effect.catch(() =>
        Effect.sync(() => {
          for (const life of memberships.values()) invalidate(life);
          evidence = undefined;
          laneReadFailed = true;
          lanesChanged();
        }),
      ),
      Effect.andThen(waitBeforeRetry),
      Effect.forever,
    ),
  );

  const observeLanes = (emit: Observed<Lanes>) => {
    laneObservers.add(emit);
    emit(laneReading());
    return () => {
      laneObservers.delete(emit);
    };
  };
  const readLanes = Effect.fn("T3Engine.readLanes")(function* (quotaRecovery?: LaneId) {
    yield* Deferred.await(firstEvidence).pipe(Effect.timeout("10 seconds"));
    if (!evidence)
      return yield* new ActUnavailable({
        refusal: "unavailable",
        detail: "Engine choices are unavailable.",
      });
    return projectLanes(evidence, true, quotaRecovery);
  });
  const storedChoice = (state: ThreadView, entry: LaneRoute) => ({
    lane: entry.lane.id,
    model: state.modelSelection.model,
    ...(state.modelSelection.options ? { options: state.modelSelection.options } : {}),
  });
  const checkModel = (catalog: Lanes, choice: LaneChoice) => {
    const lane = catalog.lanes.find(({ id }) => id === choice.lane);
    if (lane?.state.is === "needs") {
      const { why } = lane.state;
      if (why === "quota-exhausted")
        return { cause: why, problem: "Quota exceeded. Check your plan and billing details." };
      if (why === "out-of-credit") return { cause: why, problem: "Credit balance is too low." };
      return {
        cause: why,
        problem: {
          install: "Install the engine in Settings before sending.",
          "sign-in": "Sign in from Settings before sending.",
          "add-key": "Add your API key in Settings before sending.",
          "fix-gateway": "Check the gateway in Settings before sending.",
          "check-again": "This engine choice is unavailable. Check its status in Settings.",
        }[laneNeedAct(why, lane.pays)],
      };
    }
    if (lane?.state.is === "checking")
      return {
        cause: "checking" as const,
        problem: `Pea is still checking ${lane.engine === "codex" ? "Codex" : "Claude"}. Try again in a moment.`,
      };
    if (lane?.state.is === "off")
      return {
        cause: "off" as const,
        problem: `${lane.engine === "codex" ? "Codex" : "Claude"} is disabled.`,
      };
    const resolved = resolveLaneChoice(catalog.lanes, choice);
    return resolved?.valid
      ? { model: resolved.model }
      : {
          cause: "model-unavailable" as const,
          problem: "This model or its options are no longer offered.",
        };
  };

  const observeCommands = (id: LaneId, emit: Observed<ComposerCommands>) => {
    const entry = byLane(id);
    if (!entry) {
      emit([]);
      return () => {};
    }
    const instanceId = ProviderInstanceId.make(entry.instanceId);
    const scan = Effect.fn("T3Engine.composerCommands")(function* () {
      const { providers } = yield* rpc["server.refreshProviders"]({
        instanceId,
        cwd: options.workspaceRoot,
        workspaceSnapshotsOnDemand: true,
      }).pipe(Effect.timeout("30 seconds"));
      const snapshot = providers
        .find((row) => row.instanceId === instanceId)
        ?.workspaceSnapshots?.find(({ cwd }) => samePath(cwd, options.workspaceRoot));
      const commands = new Map<string, ComposerCommands[number]>();
      for (const { name, description } of snapshot?.slashCommands ?? [])
        commands.set(name, { kind: "command", name, ...(description ? { description } : {}) });
      for (const skill of snapshot?.skills ?? []) {
        if (!skill.enabled || skill.userInvocable === false || commands.has(skill.name)) continue;
        const description = skill.shortDescription ?? skill.description;
        commands.set(skill.name, {
          kind: skill.userInvocationOnly ? "command" : "skill",
          name: skill.name,
          ...(description ? { description } : {}),
        });
      }
      emit([...commands.values()]);
      yield* Effect.sleep(!snapshot || snapshot.slashCommandsPending ? "5 seconds" : "5 minutes");
    });
    const fiber = observe(
      scan().pipe(
        Effect.catch(() =>
          Effect.sync(() => emit({ error: "The command catalog is unavailable" })).pipe(
            Effect.andThen(Effect.sleep("5 seconds")),
          ),
        ),
        Effect.forever,
      ),
    );
    return () => fiber.interruptUnsafe();
  };

  const ensureProject = Effect.fn("T3Engine.ensureProject")(function* () {
    const existing = workspaceProject();
    if (existing) return existing;
    const id = stableId("Pea workspace", normalize(options.workspaceRoot));
    const project = yield* rpc["projects.mutate"]({
      type: "project.create",
      commandId: id,
      projectId: id,
      title: "Pea",
      workspaceRoot: options.workspaceRoot,
      createWorkspaceRootIfMissing: true,
    }).pipe(Effect.timeout("10 seconds"));
    rememberProject(project);
    return project;
  });

  const setModel = Effect.fn("T3Engine.setModel")(function* (
    input: Parameters<AgentHandle["setModel"]>[0],
  ) {
    const { session } = input;
    let choice: LaneChoice;
    if (session !== undefined) {
      const thread = yield* view(session);
      if (thread.archived) return refuse("closed", "The session is archived");
      const entry = byInstance(thread.modelSelection.instanceId);
      if (!entry) return refuse("refused", retired(thread.modelSelection.instanceId));
      choice = {
        lane: entry.lane.id,
        model: input.model,
        ...(input.options === undefined ? {} : { options: input.options }),
      };
    } else choice = input;
    const selection = checkModel(yield* readLanes(), choice);
    if (selection.problem) return refuse("refused", selection.problem);
    const entry = byLane(choice.lane);
    if (!entry) return refuse("refused", "This engine choice is no longer available.");
    if (session) {
      yield* dispatch({
        type: "thread.model-selection.set",
        commandId: randomUUID(),
        threadId: session,
        modelSelection: modelSelection(entry, choice),
      });
    } else {
      yield* defaultWrites.withPermit(
        Effect.gen(function* () {
          if (options.saveDefault)
            yield* options.saveDefault(choice).pipe(
              Effect.mapError(
                () =>
                  new ActUnavailable({
                    refusal: "unavailable",
                    detail: "Could not save the default for new chats.",
                  }),
              ),
            );
          defaultChoice = choice;
          lanesChanged();
        }),
      );
    }
    return ok(choice);
  });

  const modelSelection = (
    { instanceId }: LaneRoute,
    { model, options }: LaneChoice,
  ): typeof Wire.ModelSelection.Type => ({
    instanceId,
    model,
    ...(options === undefined ? {} : { options }),
  });

  type SendWatch = { entry: LaneRoute; life: Membership; model: Model; order: number };
  const watchingSends = new Set<string>();
  const watchSend = Effect.fn("T3Engine.watchSend")(function* (
    session: SessionRef,
    messageId: string,
    original?: SendWatch,
    launching = false,
  ) {
    if (watchingSends.has(messageId)) return;
    watchingSends.add(messageId);
    const order = original?.order ?? ++sendOrder;
    let awaitingLaunch = launching;
    const watch = Effect.fn("T3Engine.watchSend")(function* () {
      let projection: ThreadView | undefined;
      let observed = original;
      const outcome = yield* rpc["orchestration.subscribeThread"]({ threadId: session }).pipe(
        // First delivery can subscribe before launch creates the thread.
        Stream.mapError((error) =>
          awaitingLaunch && readFailure(error).refusal === "missing"
            ? new ReloadProjection()
            : error,
        ),
        Stream.mapEffect(
          Effect.fn("T3Engine.sendFrame")(function* (frame) {
            if (frame.kind === "snapshot") {
              awaitingLaunch = false;
              projection = new ThreadView(frame.projection);
            }
            if (frame.kind === "event" && projection) {
              const change = yield* projection.apply(frame.event);
              if (change === "refetch") projection = new ThreadView(yield* readProjection(session));
            }
            const run =
              projection &&
              [...projection.runs.values()].find(
                ({ userMessageId }) => userMessageId === messageId,
              );
            if (run && projection && !observed) {
              const entry = byInstance(projection.modelSelection.instanceId);
              const life = entry && memberships.get(entry.instanceId);
              if (!entry || !life) return {};
              // Replaying settled history cannot replace newer setup evidence.
              if (
                run.completedAt &&
                [...projection.runs.values()].some(
                  (later) => later.ordinal > run.ordinal && later.startedAt !== null,
                )
              )
                return {};
              const model = projection.modelSelection.model;
              observed = { entry, life, model: { model, label: model }, order };
            }
            if (!observed) return;
            const { entry, model } = observed;
            if (run?.status === "completed") return { result: { model } };
            if (run?.status === "failed") {
              const failure = projection?.failureOf(run.id);
              if (failure) {
                const result = refusedLane(entry, failure.interpreted);
                yield* diagnostics.event("turn-failed", {
                  sessionId: session,
                  runId: run.id,
                  messageId,
                  setupId: entry.lane.id,
                  model: catalogModelForAudit(model.model, [model], options.diagnosticSecrets?.()),
                  failureClass: failure.raw.class,
                  failureCode: failure.raw.code,
                  retryable: failure.raw.retryable,
                  cause: result?.why ?? "unclassified",
                  diagnostic: failure.interpreted.message,
                });
                return { result };
              }
            }
            if (run && ["cancelled", "interrupted", "rolled_back"].includes(run.status)) return {};
          }),
        ),
        Stream.filter((value) => value !== undefined),
        Stream.concat(Stream.fail(new ReloadProjection())),
        Stream.runHead,
      );
      const result = outcome._tag === "Some" ? outcome.value.result : undefined;
      if (!observed) return;
      const { entry, life } = observed;
      if (
        !result ||
        memberships.get(entry.instanceId) !== life ||
        life.invalidated >= order ||
        (life.result?.order ?? 0) > order
      )
        return;
      life.result = { result, order };
      lanesChanged();
    });
    return yield* watch().pipe(
      Effect.retry({ schedule: sendWatchBackoff, while: retrySendWatch }),
      Effect.timeout("12 hours"),
      Effect.tapCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) => {
          const error = Cause.findErrorOption(cause);
          const failure = error._tag === "Some" ? error.value : undefined;
          return diagnostics.event("send-watch-abandoned", {
            sessionId: session,
            messageId,
            cause: Cause.isTimeoutError(failure)
              ? "timeout"
              : failure instanceof RpcClientError.RpcClientError
                ? "transport"
                : "unknown",
            failureClass:
              failure instanceof RpcClientError.RpcClientError
                ? failure.reason._tag
                : failure?._tag,
          });
        },
      ),
      Effect.ignore,
      Effect.ensuring(Effect.sync(() => watchingSends.delete(messageId))),
      Effect.interruptible,
      Effect.forkIn(engineScope),
    );
  });

  type SendFacts = {
    attempted: boolean;
    delivery: Parameters<AgentHandle["send"]>[0]["delivery"]["kind"];
    setupId?: string;
    model: ReturnType<typeof catalogModelForAudit>;
    cause?: DiagnosticReason;
  };
  type TurnEvidence = {
    entry: LaneRoute;
    model: ReturnType<typeof catalogModelForAudit>;
    sessionId: SessionRef;
    messageId: string;
    delivery: SendFacts["delivery"] | "resume";
    onAttempt?: () => void;
    beforeDispatch?: Effect.Effect<void, unknown>;
  };
  const dispatchTurn = (command: Schema.Json, evidence: TurnEvidence) =>
    recordTurn(evidence, () =>
      rpc["orchestration.dispatchCommand"](command).pipe(Effect.timeout("12 seconds")),
    );
  const launchTurn = (
    input: Parameters<(typeof rpc)["orchestration.launchThread"]>[0],
    evidence: TurnEvidence,
  ) =>
    recordTurn(evidence, () =>
      rpc["orchestration.launchThread"](input).pipe(Effect.timeout("20 seconds")),
    );
  const recordTurn = <A, E>(
    { entry, model, sessionId, messageId, delivery, onAttempt, beforeDispatch }: TurnEvidence,
    send: () => Effect.Effect<A, E>,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const savedSetup = yield* restore(
          options.savedSetupEvidence?.(entry) ?? Effect.succeed(unknownEvidence),
        );
        const attemptId = randomUUID();
        const recorded = yield* diagnostics.send({
          phase: "attempt",
          attemptId,
          dispatchAt: yield* Clock.currentTimeMillis,
          sessionId,
          messageId,
          delivery,
          billingScope: "whole-turn",
          requested: {
            setupId: entry.instanceId,
            model,
            payer: entry.lane.pays,
            engine: entry.lane.engine,
            routeKind: entry.lane.via.kind,
          },
          savedSetup,
        });
        onAttempt?.();
        if (!recorded) return yield* new PayerRecordUnavailable();
        return yield* restore(
          (beforeDispatch ?? Effect.void).pipe(Effect.andThen(Effect.suspend(send))),
        ).pipe(
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              yield* diagnostics.send({
                phase: "outcome",
                attemptId,
                observedAt: yield* Clock.currentTimeMillis,
                outcome: Exit.isSuccess(exit)
                  ? "accepted"
                  : Option.getOrUndefined(Cause.findErrorOption(exit.cause)) instanceof
                      PreDispatchStopped
                    ? "refused"
                    : "unknown",
              });
            }),
          ),
        );
      }),
    );
  const send = Effect.fn("T3Engine.send")(function* (input: Parameters<AgentHandle["send"]>[0]) {
    const commandId = randomUUID();
    const session = input.session ?? SessionRef.make(stableId("session", input.draftRevision));
    const { text, attachments } = input;
    const digest = stableId(canonicalRouteInput({ text, attachments }));
    const messageId = stableId("message", session, input.draftRevision, digest);
    const facts: SendFacts = {
      attempted: false,
      delivery: input.delivery.kind,
      setupId: input.model?.lane,
      model: "other",
    };
    const report = (outcome?: SendOutcome) =>
      diagnostics.send({
        phase: "local",
        sessionId: session,
        messageId,
        delivery: input.delivery.kind,
        setupId: facts.setupId,
        model: facts.model,
        outcome: outcome ? (outcome.ok ? "accepted" : "refused") : "unknown",
        runId: outcome?.ok ? outcome.value.run?.turn : undefined,
        cause: facts.cause ?? (outcome?.ok === false ? outcome.refusal : undefined),
      });
    if (!input.draftRevision.trim()) {
      const outcome = refuse("stale", "A draft revision is required");
      facts.cause = "draft-revision-required";
      yield* report(outcome);
      return outcome;
    }
    const work = sendTurn(input, commandId, messageId, digest, session, facts).pipe(
      Effect.ensuring(Effect.sync(() => sendingOn.delete(session))),
    );
    const owned = act(withChatAct(session, work)).pipe(
      Effect.onExit((exit) =>
        facts.attempted ? Effect.void : report(Exit.isSuccess(exit) ? exit.value : undefined),
      ),
    );
    // The caller only joins the send. The engine scope owns dispatch, the chat
    // admission, and receipt settlement even after that caller leaves.
    const fiber = yield* owned.pipe(Effect.forkIn(engineScope, { uninterruptible: false }));
    return yield* Fiber.join(fiber);
  });

  const sendTurn = Effect.fn("T3Engine.sendTurn")(function* (
    input: Parameters<AgentHandle["send"]>[0],
    commandId: string,
    messageId: string,
    digest: string,
    session: SessionRef,
    facts: SendFacts,
  ) {
    const { delivery } = input;
    const decline = (
      refusal: Parameters<typeof refuse>[0],
      detail: string,
      cause: DiagnosticReason,
    ) => {
      facts.cause = cause;
      return refuse(refusal, detail);
    };
    const unconfirmed = () =>
      decline(
        "unavailable",
        "Pea could not confirm this message. Check the chat before sending it again.",
        "delivery-unconfirmed",
      );
    const receipts = deliveryReceipts(options.receiptRoot, stableId(session));
    const entries = yield* receipts.read();
    const prior = entries.find(({ id }) => id === messageId);
    const accepted = <E>(runId: Effect.Effect<string | undefined, E>) =>
      Effect.gen(function* () {
        const run = yield* runId;
        if (!prior?.accepted)
          yield* receipts.write(messageId, {
            id: messageId,
            digest,
            accepted: true,
            ...(run && { run }),
          });
        return ok({ session, ...(run && { run: { thread: session, turn: run } }) });
      });
    if (prior?.accepted) {
      facts.cause = "replayed";
      if (!watchingSends.has(messageId)) {
        const observed = yield* Effect.option(view(session));
        const run =
          observed._tag === "Some"
            ? [...observed.value.runs.values()].find(
                ({ userMessageId }) => userMessageId === messageId,
              )
            : undefined;
        if (run && !run.completedAt) yield* watchSend(session, messageId);
      }
      return yield* accepted(Effect.succeed(prior.run));
    }
    // The caller may have lost its first reply before it learned the session id.
    const current = yield* view(session).pipe(
      Effect.catchTag("ActUnavailable", (error) =>
        !input.session && error.refusal === "missing"
          ? Effect.succeed(undefined)
          : prior
            ? Effect.succeed(undefined)
            : Effect.fail(error),
      ),
    );
    if (current) {
      facts.setupId = current.modelSelection.instanceId;
    }
    // The composed message ID owns its original result across delivery choices.
    if (current?.messages.has(messageId)) {
      watchBinding(session, Boolean(current.activeRun));
      facts.cause = "replayed";
      const run = current.messages.get(messageId)?.runId ?? undefined;
      if (!run || !current.runs.get(run)?.completedAt) yield* watchSend(session, messageId);
      return yield* accepted(Effect.succeed(run));
    }
    if (prior) return unconfirmed();
    if (current?.archived) return decline("closed", "The session is archived", "archived");
    const checkDelivery = (state: ThreadView | undefined): TargetRefusal | undefined => {
      if (delivery.kind === "send" && state?.delivery.busy)
        return {
          kind: "target-busy",
          outcome: decline(
            "refused",
            "Pea is still running. Interrupt or queue your message.",
            "busy",
          ),
        };
      if (delivery.kind === "interrupt") {
        const stale = checkAttempt(session, state, delivery);
        if (stale) {
          facts.cause = "run-changed";
          return { kind: "target-changed", outcome: stale };
        }
        const run = state?.activeRun;
        if (
          run?.status !== "running" ||
          ![...(state?.providerTurns.values() ?? [])].some(
            (turn) => turn.runAttemptId === delivery.attempt && turn.status === "running",
          )
        )
          return {
            kind: "target-not-interruptible",
            outcome: decline(
              "refused",
              "Pea can’t interrupt this turn right now. Queue your message or wait.",
              "turn-not-interruptible",
            ),
          };
      }
    };
    const blocked = checkDelivery(current);
    if (blocked) return blocked.outcome;
    const entry = current
      ? byInstance(current.modelSelection.instanceId)
      : byLane(input.model?.lane);
    const life = entry && memberships.get(entry.instanceId);
    if (!entry || !life)
      return decline(
        "refused",
        current
          ? retired(current.modelSelection.instanceId)
          : "This engine choice is no longer available.",
        "setup-unavailable",
      );
    sendingOn.set(session, entry.instanceId);
    const stored = current ? storedChoice(current, entry) : input.model;
    if (!stored) return decline("refused", "Choose a model to continue.", "model-required");
    const catalog = yield* readLanes();
    // A started chat's stored options go stale when its model stops offering them. The chat
    // keeps its lane and model; the options the model still offers are written before the send.
    const choice = (current && resolveLaneChoice(catalog.lanes, stored)?.choice) || stored;
    const staleOptions = (choice.options?.length ?? 0) !== (stored.options?.length ?? 0);
    const checked = checkModel(catalog, choice);
    if (!checked.model) return decline("refused", checked.problem, checked.cause);
    const { model } = checked;
    facts.model = catalogModelForAudit(choice.model, [model], options.diagnosticSecrets?.());
    const order = ++sendOrder;
    const prepared = yield* prepareMessage(input, messageId, current);
    if (prepared.missingAttachments) return missingAttachments(prepared.missingAttachments);
    const message = { messageId, ...prepared };
    // Preparation awaits. The lane is read again as the last step before the engine call.
    const stillReady = readLanes().pipe(
      Effect.map((lanes) =>
        memberships.get(entry.instanceId) === life
          ? checkModel(lanes, choice)
          : {
              model: undefined,
              cause: "setup-unavailable" as const,
              problem: current
                ? retired(current.modelSelection.instanceId)
                : "This engine choice is no longer available.",
            },
      ),
    );
    const localBrowser = yield* LocalBrowserSend;
    const browserSend = options.browserSend;
    const sendWithBrowserAuthority = <A, E>(
      send: Effect.Effect<A, E>,
      rejected: (refusal: Extract<PreDispatchRefusal, { kind: "browser-grant-refused" }>) => void,
    ) =>
      localBrowser && browserSend
        ? Effect.try({
            try: () => browserSend.allowBrowserMessage(session, messageId, localBrowser),
            catch: () => new BrowserGrantRefused(),
          }).pipe(
            Effect.tapError(() => Effect.sync(() => rejected({ kind: "browser-grant-refused" }))),
            Effect.andThen(send),
            Effect.onError(() =>
              Effect.sync(() => browserSend.revokeBrowserMessage(session, messageId)),
            ),
          )
        : send;
    const deliveryFailure = Effect.fn("T3Engine.deliveryFailure")(function* (error: unknown) {
      const rejectedUpload = Schema.is(
        Schema.Struct({
          _tag: Schema.Literal("OrchestrationV2ThreadLaunchError"),
          message: Schema.String.check(
            Schema.isPattern(/^Attachment '.+' cannot be sent: attachment not found/s),
          ),
        }),
      )(error);
      // The upload can disappear after preflight and before the engine claims it.
      if (rejectedUpload && input.attachments.some((ref) => stagedAssets.has(ref))) {
        const files = yield* stagedFiles();
        const attached = current?.attachmentIndex();
        const missing = input.attachments.filter(
          (ref) => stagedAssets.has(ref) && !attached?.has(ref) && !files.has(ref),
        );
        if (missing.length) return missingAttachments(missing);
      }
      return unconfirmed();
    });
    const deliver = <A, E, F>(
      operation: (evidence: TurnEvidence) => Effect.Effect<A, E>,
      runId: (result: A) => Effect.Effect<string | undefined, F>,
      checkTarget: () => Effect.Effect<
        ReturnType<typeof checkDelivery>,
        Effect.Error<ReturnType<typeof view>>
      > = () => Effect.succeed(undefined),
    ) => {
      let pendingPersisted = false;
      let refused: PreDispatchRefusal | undefined;
      let stopWatching: Effect.Effect<void> = Effect.void;
      const clear = receipts.write(messageId);
      let declined: Outcome<never> | undefined;
      const beforeDispatch = Effect.gen(function* () {
        yield* receipts.write(messageId, { id: messageId, digest, accepted: false }).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              pendingPersisted = true;
            }),
          ),
          Effect.uninterruptible,
        );
        const changed = yield* checkTarget();
        if (changed) {
          refused = changed;
          declined = changed.outcome;
          return yield* new PreDispatchStopped();
        }
        // Follow the message ID before issuing the command. The stream can
        // reveal an accepted run while its command reply is still in flight.
        yield* watchSend(session, messageId, { entry, life, model, order }, !current).pipe(
          Effect.tap((watcher) =>
            Effect.sync(() => {
              stopWatching = watcher ? Fiber.interrupt(watcher) : Effect.void;
            }),
          ),
          Effect.uninterruptible,
        );
        const final = yield* stillReady;
        if (final.problem) {
          refused = { kind: "setup-unavailable" };
          declined = decline("refused", final.problem, final.cause);
          return yield* new PreDispatchStopped();
        }
      });
      return Effect.gen(function* () {
        const result = yield* sendWithBrowserAuthority(
          Effect.suspend(() =>
            operation({
              entry,
              model: facts.model,
              sessionId: session,
              messageId,
              delivery: facts.delivery,
              onAttempt: () => {
                facts.attempted = true;
              },
              beforeDispatch,
            }),
          ),
          (reason) => {
            refused = reason;
          },
        ).pipe(Effect.result);
        if (Result.isFailure(result)) {
          if (declined) return declined;
          if (result.failure instanceof PayerRecordUnavailable) {
            return decline("unavailable", payerRecordRefusal, "unclassified");
          }
          if (result.failure instanceof BrowserGrantRefused)
            return decline(
              "unavailable",
              "Pea could not grant browser access for this message. Try again.",
              "unclassified",
            );
          return yield* deliveryFailure(result.failure);
        }
        return yield* accepted(runId(result.success));
      }).pipe(
        Effect.onExit(() =>
          pendingPersisted && refused && receiptDisposition[refused.kind] === "clear"
            ? stopWatching.pipe(Effect.andThen(clear), Effect.orDie)
            : Effect.void,
        ),
      );
    };
    if (!current) {
      const selection = modelSelection(entry, choice);
      const project = yield* ensureProject();
      const initialMessage = yield* wireJson(message);
      return yield* deliver(
        (evidence) =>
          launchTurn(
            {
              commandId,
              threadId: session,
              creationSource: "web",
              projectId: project.id,
              title: input.text.trim().slice(0, 100) || "Pea",
              modelSelection: selection,
              runtimeMode: "full-access",
              interactionMode: "default",
              workspaceStrategy: { type: "root" },
              initialMessage,
            },
            evidence,
          ),
        (launched) =>
          Effect.sync(() => {
            watchBinding(launched.threadId, true);
            return new ThreadView(launched.projection).messages.get(messageId)?.runId ?? undefined;
          }),
      );
    }
    const dispatchMode =
      delivery.kind === "interrupt"
        ? { type: "restart_active", targetRunId: delivery.run.turn }
        : delivery.kind === "queue"
          ? { type: "queue_after_active" }
          : { type: "start_immediately" };
    const command = yield* wireJson({
      type: "message.dispatch",
      threadId: session,
      commandId,
      ...creation,
      ...message,
      dispatchMode,
      ...(delivery.kind === "queue" ? { explicitQueue: true } : {}),
      ...(delivery.kind === "interrupt" && staleOptions
        ? { modelSelection: modelSelection(entry, choice) }
        : {}),
    });
    if (staleOptions && delivery.kind !== "interrupt")
      yield* dispatch({
        type: "thread.model-selection.set",
        commandId: randomUUID(),
        threadId: session,
        modelSelection: modelSelection(entry, choice),
      });
    return yield* deliver(
      (evidence) => dispatchTurn(command, evidence),
      () =>
        view(session).pipe(
          Effect.map((state) => state.messages.get(messageId)?.runId ?? undefined),
        ),
      () => view(session).pipe(Effect.map(checkDelivery)),
    );
  });

  const stopRun = (session: SessionRef, turn: string) =>
    dispatch({
      type: "run.interrupt",
      commandId: randomUUID(),
      threadId: session,
      runId: turn,
      // The engine requires this flag to interrupt the run's children and pause its queue.
      holdQueue: true,
    });

  const closeStopTree = Effect.fn("T3Engine.closeStopTree")(function* (
    session: SessionRef,
    before: ThreadView,
    targets: readonly string[],
    expected: RunningAttempt | undefined,
  ) {
    const stopped: RunRef[] = targets.map((turn) => ({ thread: session, turn }));
    const fences = stopped.flatMap((ref) => {
      const attempt = before.runs.get(ref.turn)?.activeAttemptId;
      return attempt ? [{ ...ref, attempt }] : [];
    });
    const visited = new Set([session]);
    const collect = Effect.fn("T3Engine.collectStopTree")(function* collectStopTree(
      state: ThreadView,
      parentRunId: string,
    ): Effect.fn.Return<void, Effect.Error<ReturnType<typeof view>>> {
      for (const child of state.subagents.values()) {
        if (!child.childThreadId || child.runId !== parentRunId || visited.has(child.childThreadId))
          continue;
        const ref = child.childThreadId;
        const childState = yield* view(ref);
        const childRun = childState.activeRun;
        if (
          !childRun ||
          (child.origin === "app_owned" && !childState.ownsDelegatedRun(child.id, childRun))
        )
          continue;
        visited.add(ref);
        stopped.push({ thread: ref, turn: childRun.id });
        if (childRun.activeAttemptId)
          fences.push({ thread: ref, turn: childRun.id, attempt: childRun.activeAttemptId });
        yield* collect(childState, childRun.id);
      }
      return;
    });
    for (const target of targets) yield* collect(before, target);
    const current = yield* view(session);
    const stale = checkAttempt(session, current, expected);
    if (stale) return stale;
    if (!expected && targets.some((target) => !current.idleStopTargets.includes(target)))
      return refuse("stale", "The active turn changed before it could be stopped");
    // Close Pe write authority only after all stale checks and before any provider interrupt.
    if (authority) for (const ref of fences) yield* authority.closePeRunAuthority(ref);
    return ok({ stopped });
  });

  const cancel = Effect.fn("T3Engine.cancel")(function* (
    input: Parameters<AgentHandle["cancel"]>[0],
  ) {
    const { session } = input;
    if (input.queued && input.queued.thread !== session)
      return refuse("stale", "The turn belongs to another chat");
    const before = yield* view(session);
    if (input.queued) {
      if (before.runs.get(input.queued.turn)?.status !== "queued")
        return refuse("stale", "This message is no longer queued");
      return yield* dispatch({
        type: "queued-run.cancel",
        commandId: stableId("cancel-queued", session, input.queued.turn),
        threadId: session,
        runId: input.queued.turn,
      }).pipe(Effect.as(ok({ stopped: [input.queued] })));
    }
    const stale = checkAttempt(session, before, input.target);
    if (stale) return stale;
    const targets = input.target ? [input.target.run.turn] : before.idleStopTargets;
    if (!targets.length) {
      if (options.closeBrowser && (yield* options.closeBrowser(session)))
        return ok({ stopped: [] });
      return refuse("closed", "There is no work to stop");
    }
    const closed = yield* closeStopTree(session, before, targets, input.target);
    if (!closed.ok) return closed;
    for (const target of targets) yield* stopRun(session, target);
    if (options.closeBrowser) yield* options.closeBrowser(session);
    return closed;
  });

  const forkSession = Effect.fn("T3Engine.fork")(function* (
    input: Parameters<AgentHandle["fork"]>[0],
  ) {
    const state = yield* view(input.session);
    if (!byInstance(state.modelSelection.instanceId))
      return refuse("refused", retired(state.modelSelection.instanceId));
    const messageId = input.at ? (state.itemMessages.get(input.at) ?? input.at) : undefined;
    const runId = messageId ? state.messages.get(messageId)?.runId : undefined;
    if (input.at && !runId) return refuse("missing", "The message has no fork point");
    const target = SessionRef.make(randomUUID());
    yield* dispatch({
      type: "thread.fork",
      commandId: randomUUID(),
      sourceThreadId: input.session,
      targetThreadId: target,
      ...creation,
      sourcePoint: runId ? { type: "run", runId } : { type: "latest_stable" },
    });
    return ok({ session: target });
  });

  const act = <A extends Outcome<unknown>>(effect: Effect.Effect<A, unknown>) =>
    effect.pipe(
      Effect.catch((error) =>
        Effect.succeed(
          error instanceof ActUnavailable
            ? refuse(error.refusal, error.detail)
            : refuse(
                "unavailable",
                "Pea did not confirm that change. Check the chat before trying again.",
              ),
        ),
      ),
      Effect.catchDefect(() =>
        Effect.succeed(
          refuse(
            "unavailable",
            "Pea received an unreadable reply. Check the chat before trying again.",
          ),
        ),
      ),
    );
  const handle: AgentHandle = {
    send,
    cancel: (input) =>
      act(input.queued ? cancel(input) : withChatAct(input.session, cancel(input))),
    fork: (input) => act(forkSession(input)),
    setModel: (input) => {
      const work = act(setModel(input));
      if (input.session !== undefined) return work;
      return work.pipe(
        Effect.tap((outcome) => {
          const lane = projectLanes(evidence, true).lanes.find(({ id }) => id === input.lane);
          return diagnostics.event("settings-act", {
            act: "set-default",
            setupId: input.lane,
            model: catalogModelForAudit(
              input.model,
              lane?.state.is === "ready" ? lane.state.models : [],
              options.diagnosticSecrets?.(),
            ),
            outcome: outcome.ok ? "accepted" : "refused",
            cause: outcome.ok ? undefined : outcome.refusal,
          });
        }),
      );
    },
    organize: (input) =>
      act(
        input.act.kind === "resumeQueue"
          ? withChatAct(input.session, organize(input))
          : organize(input),
      ),
  };
  const assets: AssetPort = {
    stage: (input) => act(stage(input)),
  };
  return {
    handle,
    refreshProvider,
    replaceLanes: (next: AppliedLanes, refresh: readonly LaneId[] = []) => {
      const wanted = new Set(next.map(({ instanceId }) => instanceId));
      const changed = new Set<string>();
      for (const [id, life] of memberships) {
        if (wanted.has(id)) continue;
        observe(
          diagnostics.event("setup-lifecycle", {
            act: "retired",
            setupId: id,
            outcome: "unlisted",
          }),
        );
        changed.add(id);
        memberships.delete(id);
        const close = Scope.closeUnsafe(life.scope, Exit.succeed(undefined));
        if (close) observe(Effect.uninterruptible(close));
      }
      for (const entry of next) {
        if (memberships.has(entry.instanceId)) continue;
        admit(entry);
        changed.add(entry.instanceId);
      }
      for (const id of refresh) {
        const life = memberships.get(id);
        if (life) {
          life.probeGeneration++;
          delete life.report;
          delete life.work;
          life.probe = "queued";
          invalidate(life);
        }
      }
      routes = next;
      for (const { instanceId } of routes) {
        const row = settledRow(evidence, instanceId);
        const life = memberships.get(instanceId);
        if (row && life && !life.lastReport) rememberReport(life, row);
      }
      recordInstallationReports(evidence);
      for (const entry of routes) {
        if (refresh.includes(entry.instanceId))
          observe(refreshProvider(entry.instanceId).pipe(Effect.ignore));
        else {
          const life = memberships.get(entry.instanceId);
          if (life && evidence && !settledRow(evidence, entry.instanceId))
            queueMissingProbe(entry, life);
        }
      }
      lanesChanged();
      if (changed.size) for (const emit of membershipObservers) emit(changed);
    },
    activeInstances: () =>
      Effect.all([rpc["orchestration.subscribeShell"]({}).pipe(Stream.runHead), readArchive()], {
        concurrency: 2,
      }).pipe(
        Effect.timeout("10 seconds"),
        Effect.map(([shell, archive]) => {
          if (
            shell._tag !== "Some" ||
            shell.value.kind !== "snapshot" ||
            shell.value.resolvedRepositoryIdentityRoots !== undefined
          )
            return undefined;
          return new Set<string>([
            ...sendingOn.values(),
            ...[...shell.value.snapshot.threads, ...archive.threads]
              .filter(
                (thread) =>
                  thread.activeRunId !== null ||
                  thread.pendingBackgroundTasks?.length ||
                  thread.pendingRuntimeRequest ||
                  ["preparing", "queued", "starting", "running", "waiting"].includes(thread.status),
              )
              .map((thread) => thread.modelSelection.instanceId),
          ]);
        }),
        Effect.orElseSucceed(() => undefined),
      ),
    assets,
    observeSession,
    observeLanes,
    observeCommands,
    settings: rpc.settings,
    browserPolicyLocks: () =>
      rpc.subscribeServerConfig({ workspaceSnapshotsOnDemand: true }).pipe(
        Stream.runHead,
        Effect.timeout("10 seconds"),
        Effect.map((frame) =>
          frame._tag === "Some" && frame.value.type === "snapshot"
            ? (frame.value.config.managedPolicy?.lockedSettings ?? [])
            : [],
        ),
      ),
    providers: {
      ...providerRuntime(rpc, refreshProvider),
      diagnostics,
      lanes: () => routes,
      engineInstallation: (name: LaneIdentity["engine"]) => installationFrom(evidence, name),
      subscriptionAccount: (entry: LaneRoute) => {
        const source = subscriptionSource(entry, routes);
        return source ? settledRow(evidence, source)?.auth : undefined;
      },
      forgetSend: (lane: LaneId) => {
        const life = memberships.get(lane);
        if (!life) return;
        invalidate(life);
        lanesChanged();
      },
    },
    pid: sidecar.pid,
    origin: sidecar.origin,
    observeRoster: (emit: Observed<readonly SessionRow[]>) => {
      rosterObservers.add(emit);
      if (rosterReady) {
        const rows = roster();
        emit(rows);
        scheduleWake(rows);
      }
      return () => {
        rosterObservers.delete(emit);
        if (!rosterObservers.size) {
          cancelWake?.();
          cancelWake = undefined;
        }
      };
    },
    readSession: (session: SessionRef) =>
      projection(session).pipe(
        Effect.map((state) => new ThreadView(state, readPicture)),
        Effect.map((value) => snapshotOf(value, parentTitleOf(value))),
        Effect.mapError(
          ({ refusal, detail }) =>
            new InvalidRead({
              problem: refusal === "missing" ? "session.missing" : "session.unavailable",
              status: refusal === "missing" ? 404 : 503,
              message: detail,
            }),
        ),
      ),
  };
});

export type SessionEngine = Omit<Effect.Success<ReturnType<typeof openEngine>>, "settings"> & {
  readonly settings: import("./agent-settings.ts").T3SettingsClient;
};
