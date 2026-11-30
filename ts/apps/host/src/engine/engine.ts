import { createHash, randomUUID } from "node:crypto";
import { normalize } from "node:path";
import {
  Clock,
  Context,
  DateTime,
  Deferred,
  Effect,
  FiberSet,
  Result,
  Schema,
  type Scope,
  Stream,
} from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import {
  isActiveRun,
  QueuedRef,
  SessionRef,
  type AgentHandle,
  type AgentModels,
  type AssetPort,
  type AssetRef,
  type ComposerCommands,
  type MessageDraft,
  type ModelChoice,
  type ModelTrait,
  type Outcome,
  type RunRef,
  type SessionRow,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import {
  gatewayModelRefusal,
  offerGatewayModels,
  type AppliedGatewayCatalog,
} from "./gateway-models.ts";
import { connectT3 } from "./rpc.ts";
import { providerRuntime } from "./provider-wire.ts";
import { BindingProjection, makeBindingFeed } from "./binding-feed.ts";
import type { RunBindingFeed } from "./run-binding.ts";
import { startSidecar } from "./sidecar.ts";
import { InvalidRead } from "@pe/host-internal/read-errors";
import { contextOf, phase, sessionRows, ThreadView, type ViewChange } from "./view.ts";
import * as Wire from "./wire.ts";

export const builtInClaude = "claudeAgent";
export const managedClaude = "pea-claude";

export interface EngineOptions {
  readonly baseDir: string;
  readonly workspaceRoot: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly model?: typeof Wire.ModelSelection.Type;
  readonly gatewayCatalog?: AppliedGatewayCatalog;
  readonly recordFrame?: (frame: string) => void;
  readonly bindRuns?: (feed: RunBindingFeed) => Effect.Effect<
    {
      closePeRunAuthority(ref: RunRef): Effect.Effect<void>;
    },
    never,
    Scope.Scope
  >;
}

/** Stage host-owned document evidence before dispatch. A run event makes it effective. */
export const StageSendDocuments = Context.Reference<
  (session: SessionRef, messageId: string) => Effect.Effect<() => void, unknown>
>("T3Engine.StageSendDocuments", { defaultValue: () => () => Effect.succeed(() => {}) });

export type RunDocuments = {
  start(ref: RunRef, messageId: string, ordinal: number): void;
  keys(session: SessionRef): readonly string[];
  discard(session: SessionRef, messageId: string): void;
};
export const RunDocumentContext = Context.Reference<Effect.Effect<RunDocuments | undefined>>(
  "T3Engine.RunDocumentContext",
  { defaultValue: () => Effect.succeed(undefined) },
);

type Observed<T> = (value: T | { readonly error: string }) => void;
type SessionUpdate = { readonly snapshot: SessionView } | Extract<ViewChange, { kind: "item" }>;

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
const imageMimeTypes = new Set(["image/gif", "image/jpeg", "image/png", "image/webp"]);
const pendingAssetLifetime = 24 * 60 * 60 * 1000;
const maxStagedAssets = 1024;

function modelTrait(
  descriptor: NonNullable<
    NonNullable<typeof Wire.ProviderModel.Type.capabilities>["optionDescriptors"]
  >[number],
): ModelTrait {
  const { id, label } = descriptor;
  if (descriptor.type === "boolean")
    return { id, label, kind: "boolean", defaultValue: descriptor.currentValue ?? false };
  const defaultValue =
    descriptor.currentValue ?? descriptor.options.find((option) => option.isDefault)?.id;
  return {
    id,
    label,
    kind: "select",
    choices: descriptor.options.map(({ id, label }) => ({ id, label })),
    ...(defaultValue !== undefined ? { defaultValue } : {}),
  };
}

export function catalogModels(
  providers: Extract<typeof Wire.ConfigFrame.Type, { type: "snapshot" }>["config"]["providers"],
  includeHiddenOptions = false,
): AgentModels["models"] {
  return providers
    .filter(({ enabled, instanceId }) => enabled && instanceId !== builtInClaude)
    .flatMap((provider) =>
      provider.models.map(({ slug, name, capabilities }) => {
        const descriptors = capabilities?.optionDescriptors?.filter(
          ({ id }) => includeHiddenOptions || id.toLowerCase() !== "ultracode",
        );
        return {
          instanceId: provider.instanceId,
          provider:
            provider.instanceId === managedClaude
              ? "Claude"
              : provider.instanceId === "codex"
                ? "Codex"
                : (provider.displayName ?? provider.instanceId),
          model: slug,
          label: name,
          enabled: provider.availability !== "unavailable",
          ...(descriptors?.length ? { traits: descriptors.map(modelTrait) } : {}),
        };
      }),
    );
}

class ModelCatalogEnded extends Schema.TaggedError<ModelCatalogEnded>()("ModelCatalogEnded", {}) {}
class ReloadProjection extends Schema.TaggedError<ReloadProjection>()("ReloadProjection", {}) {}
class RosterUnavailable extends Schema.TaggedError<RosterUnavailable>()("RosterUnavailable", {
  reason: Schema.Literals(["read", "ended"]),
}) {}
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
  return new ActUnavailable({ refusal: "unavailable", detail: "T3 could not read the session" });
};
const commandFailure = (error: unknown) => {
  const result = Schema.decodeUnknownOption(errorChain)(error);
  if (result._tag === "Some" && result.value._tag === "OrchestrationV2DispatchCommandError")
    return new ActUnavailable({ refusal: "refused", detail: "T3 refused the session act" });
  return new ActUnavailable({
    refusal: "unavailable",
    detail: "T3 did not acknowledge the session act",
  });
};

export const openEngine = Effect.fn("T3Engine.open")(function* (options: EngineOptions) {
  const sidecar = yield* startSidecar(options.baseDir, options.env);
  return yield* openEngineOnSidecar(options, sidecar);
});

export const openEngineOnSidecar = Effect.fn("T3Engine.openOnSidecar")(function* (
  options: EngineOptions,
  sidecar: Effect.Success<ReturnType<typeof startSidecar>>,
) {
  const rpc = yield* connectT3(sidecar, options.recordFrame);
  const observers = yield* FiberSet.make();
  const observe = yield* FiberSet.runtime(observers)();
  const { bindRuns } = options;
  const documentContext = yield* RunDocumentContext;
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
    let documents: RunDocuments | undefined;
    const projection = new BindingProjection(
      ref,
      binding.publish,
      (childId, parent, childActive) => {
        binding.publish({ kind: "thread-lineage", thread: childId, parent });
        watchBinding(childId, childActive);
      },
      (run) => {
        if (run.status !== "queued" && (isActiveRun(phase(run.status)) || run.startedAt))
          documents?.start({ thread: ref, turn: run.id }, run.userMessageId, run.ordinal);
      },
    );
    const run = Effect.gen(function* () {
      documents = yield* documentContext;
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
  const projectObservers = new Set<() => void>();
  const workspaceProject = () =>
    [...projects.values()].find(({ workspaceRoot }) =>
      samePath(workspaceRoot, options.workspaceRoot),
    );
  const projectChanged = () => {
    for (const emit of projectObservers) emit();
  };
  const rememberProject = (project: typeof Wire.Project.Type) => {
    const current = projects.get(project.id);
    if (current && DateTime.isGreaterThan(current.updatedAt, project.updatedAt)) return;
    projects.set(project.id, project);
    projectChanged();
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
  const roster = () => sessionRows(threads, clock.currentTimeMillisUnsafe());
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
      projectChanged();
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
          projectChanged();
          break;
      }
    }
  });
  const dispatch = (command: Schema.Json) =>
    rpc["orchestration.dispatchCommand"](command).pipe(
      Effect.timeout("12 seconds"),
      Effect.mapError(commandFailure),
    );
  const organize = Effect.fn("T3Engine.organize")(function* ({
    session,
    act,
  }: Parameters<AgentHandle["organize"]>[0]) {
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
        case "regenerateTitle":
          return { type: "thread.metadata.update", regenerateTitle: true };
        case "autoSettle":
          return { type: "thread.auto-settle.set", enabled: act.enabled };
        case "archive":
          return { type: "thread.archive" };
        case "restore":
          return { type: "thread.unarchive" };
      }
    })();
    yield* dispatch(yield* wireJson({ ...base, ...command }));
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

  const projection = (threadId: SessionRef) =>
    rpc["orchestration.getThreadProjection"]({ threadId }).pipe(
      Effect.timeout("10 seconds"),
      Effect.mapError(readFailure),
    );
  const view = (ref: SessionRef) =>
    projection(ref).pipe(Effect.map((state) => new ThreadView(state)));
  const stops = new Map<SessionRef, Deferred.Deferred<void>>();
  const stagedAssets = new Map<
    typeof AssetRef.Type,
    { attachment: typeof Wire.Attachment.Type; expiresAt: number }
  >();
  const stage = Effect.fn("T3Engine.stageAsset")(function* (
    input: Parameters<AssetPort["stage"]>[0],
  ) {
    const name = input.name.trim();
    const mimeType = input.mimeType.trim().toLowerCase();
    const type = imageMimeTypes.has(mimeType) ? "image" : "file";
    const sizeBytes = input.bytes.byteLength;
    const maxBytes = (type === "image" ? 10 : 50) * 1024 * 1024;
    if (!name || name.length > 255 || !mimeType || mimeType.length > 100)
      return refuse("refused", "The attachment needs a valid name and MIME type");
    if (sizeBytes === 0 || sizeBytes > maxBytes)
      return refuse("refused", "The attachment is empty or exceeds T3's size limit");
    const { attachmentId, relativeUrl } = yield* rpc["attachments.createUploadUrl"]({
      type,
      name,
      mimeType,
      sizeBytes,
    }).pipe(Effect.timeout("10 seconds"));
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
    const attachments: (typeof Wire.Attachment.Type)[] = [];
    for (const ref of input.attachments) {
      const staged = stagedAssets.get(ref);
      if (staged && staged.expiresAt <= now) stagedAssets.delete(ref);
      const attachment =
        available?.get(ref) ?? (staged && staged.expiresAt > now ? staged.attachment : undefined);
      if (!attachment)
        return yield* new ActUnavailable({
          refusal: "missing",
          detail: "An attached asset is unavailable",
        });
      attachments.push(attachment);
    }
    const { skill, ...context } = input.context;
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
      payload: { ...context, ...(invokedSkill ? { skill } : {}), assetRefs: input.attachments },
    });
    if (hasMentions && JSON.stringify(record.payload).length > 64_000)
      return yield* new ActUnavailable({
        refusal: "refused",
        detail: "The mentioned context exceeds the message limit",
      });
    // T3 expands the referenced record for the model. The Pe view restores the human's draft.
    const providerText = hasMentions
      ? [input.text.trim() ? text : "", Wire.contextReference(messageId)]
          .filter(Boolean)
          .join("\n\n")
      : text;
    return { text: providerText, attachments, context: { version: 1, records: [record] } };
  });
  const observeSession = (session: SessionRef, emit: Observed<SessionUpdate>) => {
    let current: ThreadView | undefined;
    let parentTitle: string | undefined;
    const publish = (view: ThreadView) => {
      parentTitle = parentTitleOf(view);
      emit({ snapshot: view.snapshot(parentTitle) });
    };
    const parentTitleChanged = () => {
      if (current && parentTitleOf(current) !== parentTitle) publish(current);
    };
    parentTitleObservers.add(parentTitleChanged);
    let afterSequence: number | undefined;
    const watching = Effect.suspend(() =>
      rpc["orchestration.subscribeThread"]({
        threadId: session,
        ...(afterSequence !== undefined ? { afterSequence } : {}),
      }).pipe(
        Stream.runForEach(
          Effect.fnUntraced(function* (frame) {
            if (frame.kind === "synchronized") return;
            if (frame.kind === "snapshot") {
              current = new ThreadView(frame.projection);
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
      ),
    );
    const fiber = observe(
      watching.pipe(
        Effect.catchTag("ReloadProjection", () =>
          Effect.sync(() => {
            afterSequence = undefined;
          }),
        ),
        Effect.catch(() =>
          Effect.sync(() => emit({ error: "The session reading is unavailable" })).pipe(
            Effect.andThen(waitBeforeRetry),
          ),
        ),
        Effect.forever,
      ),
    );
    return () => {
      parentTitleObservers.delete(parentTitleChanged);
      fiber.interruptUnsafe();
    };
  };

  const defaultModel = () => workspaceProject()?.defaultModelSelection ?? options.model;
  const rawCatalog = (includeHiddenOptions = false) =>
    rpc.subscribeServerConfig({ workspaceSnapshotsOnDemand: true }).pipe(
      Stream.filterMap((frame) => {
        const providers =
          frame.type === "snapshot"
            ? frame.config.providers
            : frame.type === "providerStatuses"
              ? frame.payload.providers
              : undefined;
        if (!providers) return Result.failVoid;
        return Result.succeed(catalogModels(providers, includeHiddenOptions));
      }),
    );

  const gateway = options.gatewayCatalog;
  const projectCatalog = (
    raw: AgentModels["models"],
    reading?: Effect.Success<AppliedGatewayCatalog["read"]>,
  ) => ({
    raw,
    reading,
    models: gateway ? offerGatewayModels(raw, gateway.routes, reading) : raw,
  });
  type Catalog = ReturnType<typeof projectCatalog>;
  const catalog = (includeHiddenOptions = false) => {
    const raw = rawCatalog(includeHiddenOptions);
    return gateway
      ? raw.pipe(
          Stream.mapEffect((models) =>
            Effect.map(gateway.read, (reading) => projectCatalog(models, reading)),
          ),
        )
      : raw.pipe(Stream.map((models) => projectCatalog(models)));
  };
  const selectDefault = (
    models: AgentModels["models"],
    selection: typeof Wire.ModelSelection.Type | undefined,
  ) => {
    if (selection && !gateway?.routes.has(selection.instanceId))
      return selection.instanceId === builtInClaude ? undefined : selection;
    if (!gateway) return undefined;
    if (
      selection &&
      models.some(
        ({ instanceId, model, enabled }) =>
          enabled && instanceId === selection.instanceId && model === selection.model,
      )
    )
      return selection;
    const first = models.find(
      ({ instanceId, enabled }) =>
        enabled &&
        (selection ? instanceId === selection.instanceId : gateway.routes.has(instanceId)),
    );
    return first ? { instanceId: first.instanceId, model: first.model } : undefined;
  };

  const observeCatalog = () =>
    gateway
      ? rawCatalog().pipe(
          Stream.concat(Stream.fail(new ModelCatalogEnded())),
          Stream.zipLatestWith(
            Stream.tick("5 seconds").pipe(
              Stream.mapEffect(() => gateway.read),
              Stream.changesWith((previous, current) => previous === current),
            ),
            projectCatalog,
          ),
        )
      : catalog();

  const observeModels = (emit: Observed<AgentModels>) => {
    let models: AgentModels["models"] | undefined;
    const publish = () => {
      if (!models) return;
      const selection = selectDefault(models, defaultModel());
      emit({ models, ...(selection ? { defaultModel: selection } : {}) });
    };
    projectObservers.add(publish);
    const fiber = observe(
      observeCatalog().pipe(
        Stream.runForEach((next) =>
          Effect.sync(() => {
            models = next.models;
            publish();
          }),
        ),
        Effect.catch(() =>
          Effect.sync(() => {
            models = undefined;
            emit({ error: "The model catalog is unavailable" });
          }),
        ),
        Effect.andThen(waitBeforeRetry),
        Effect.forever,
      ),
    );
    return () => {
      projectObservers.delete(publish);
      fiber.interruptUnsafe();
    };
  };
  const readCatalog = Effect.fn("T3Engine.readModelCatalog")(function* () {
    // A composer edit can carry forward an option already saved on the thread.
    const head = yield* catalog(true).pipe(Stream.runHead, Effect.timeout("10 seconds"));
    return head._tag === "Some" ? head.value : projectCatalog([]);
  });
  const offeredModel = (catalog: Catalog, choice: ModelChoice) =>
    catalog.models.find(
      (row) => row.enabled && row.instanceId === choice.instanceId && row.model === choice.model,
    );
  const unavailableModel = (catalog: Catalog, choice: ModelChoice, fallback: string) => {
    const route = gateway?.routes.get(choice.instanceId);
    if (!route) return fallback;
    const reason = gatewayModelRefusal(route, catalog.reading, new Set([choice.model]));
    return reason ? `${choice.model} is unavailable. ${reason}` : fallback;
  };
  const checkModel = (catalog: Catalog, choice: ModelChoice, fallback: string) => {
    const selected = offeredModel(catalog, choice);
    if (!selected) return unavailableModel(catalog, choice, fallback);
    const optionsValid = choice.options?.every(({ id, value }) => {
      const trait = selected.traits?.find((option) => option.id === id);
      return trait?.kind === "boolean"
        ? typeof value === "boolean"
        : trait?.choices.some((option) => option.id === value);
    });
    return optionsValid === false ? fallback : undefined;
  };

  const gatewayModelReasons = gateway
    ? Effect.fn("T3Engine.gatewayModelReasons")(function* () {
        const current = yield* readCatalog().pipe(Effect.orElseSucceed(() => undefined));
        const reasons = new Map<string, string>();
        for (const [instanceId, route] of gateway.routes) {
          if (current?.models.some((model) => model.instanceId === instanceId && model.enabled))
            continue;
          const ids = new Set(
            current?.raw
              .filter((model) => model.instanceId === instanceId)
              .map(({ model }) => model),
          );
          const reason = !current
            ? "The model catalog is unavailable."
            : current.reading && !ids.size
              ? "This engine has no models in its catalog."
              : (gatewayModelRefusal(route, current.reading, ids) ??
                "The engine runtime is unavailable.");
          reasons.set(instanceId, reason);
        }
        return reasons;
      })
    : undefined;

  const observeCommands = (instanceId: string, emit: Observed<ComposerCommands>) => {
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

  const setModel = Effect.fn("T3Engine.setModel")(function* ({
    session,
    ...choice
  }: Parameters<AgentHandle["setModel"]>[0]) {
    if (session && (yield* view(session)).archived)
      return refuse("closed", "The session is archived");
    const problem = checkModel(yield* readCatalog(), choice, "This model is no longer offered");
    if (problem) return refuse("refused", problem);
    if (session) {
      yield* dispatch({
        type: "thread.model-selection.set",
        commandId: randomUUID(),
        threadId: session,
        modelSelection: choice,
      });
    } else {
      const project = yield* ensureProject();
      const updated = yield* rpc["projects.mutate"]({
        type: "project.update",
        commandId: randomUUID(),
        projectId: project.id,
        defaultModelSelection: choice,
      }).pipe(Effect.timeout("10 seconds"));
      rememberProject(updated);
    }
    return ok(choice);
  });

  const changesDocuments = (
    session: SessionRef,
    state: ThreadView,
    targets: MessageDraft["context"]["targets"],
    documents: RunDocuments | undefined,
  ) => {
    const run = state.activeRun;
    if (!run || targets === undefined) return false;
    const active = contextOf(state.messages.get(run.userMessageId))?.payload.targets;
    const keys = new Set(active?.map(({ request }) => request.key) ?? documents?.keys(session));
    return keys.size !== targets.length || targets.some(({ request }) => !keys.has(request.key));
  };

  const send = Effect.fn("T3Engine.send")(function* (input: Parameters<AgentHandle["send"]>[0]) {
    if (!input.draftRevision.trim()) return refuse("stale", "A draft revision is required");
    const commandId = stableId("send", input.session ?? "", input.draftRevision);
    const messageId = stableId("message", commandId);
    const stop = input.session ? stops.get(input.session) : undefined;
    if (stop) yield* Deferred.await(stop);
    let state = input.session ? yield* view(input.session) : undefined;
    const newerStop = input.session ? stops.get(input.session) : undefined;
    if (newerStop && input.session) {
      yield* Deferred.await(newerStop);
      state = yield* view(input.session);
    }
    if (state?.archived) return refuse("closed", "The session is archived");
    if (state?.modelSelection.instanceId === builtInClaude && !state.messages.has(messageId))
      return refuse(
        "refused",
        "This session uses the retired Claude instance. Choose Claude in the model picker to continue.",
      );
    if (
      state &&
      gateway?.routes.has(state.modelSelection.instanceId) &&
      !state.messages.has(messageId)
    ) {
      const current = yield* readCatalog();
      if (!offeredModel(current, state.modelSelection))
        return refuse(
          "refused",
          unavailableModel(current, state.modelSelection, "This model is no longer offered"),
        );
    }
    const initialThread = input.session
      ? undefined
      : SessionRef.make(stableId("session", commandId));
    // A lost launch reply can leave an accepted first message with no session id at the caller.
    const recovered =
      initialThread && gateway
        ? yield* view(initialThread).pipe(
            Effect.catchTag("ActUnavailable", (error) =>
              error.refusal === "missing" ? Effect.succeed(undefined) : Effect.fail(error),
            ),
          )
        : undefined;
    const message = { messageId, ...(yield* prepareMessage(input, messageId, state ?? recovered)) };
    const documents = yield* documentContext;
    const stageDocuments = yield* StageSendDocuments;
    const startDocuments = (session: SessionRef, current: ThreadView) => {
      const run = current.runs.get(current.messages.get(messageId)?.runId ?? "");
      if (
        run?.userMessageId === messageId &&
        run.status !== "queued" &&
        (isActiveRun(phase(run.status)) || run.startedAt)
      )
        documents?.start({ thread: session, turn: run.id }, messageId, run.ordinal);
    };
    const findSent = (session: SessionRef, current: ThreadView) => {
      const prior = current.messages.get(messageId);
      if (prior && prior.text !== message.text)
        return refuse("stale", "The draft revision already names a different message");
      startDocuments(session, current);
      const runId = prior?.runId;
      if (!runId) return ok({ session });
      return current.runs.get(runId)?.status === "queued"
        ? ok({ session, queued: QueuedRef.make(runId) })
        : ok({ session, run: { thread: session, turn: runId } });
    };
    if (initialThread && recovered?.messages.has(messageId)) {
      const accepted = findSent(initialThread, recovered);
      if (accepted.ok) watchBinding(initialThread, Boolean(recovered.activeRun));
      return accepted;
    }
    if (initialThread) {
      const project = yield* ensureProject();
      const saved = project.defaultModelSelection ?? options.model;
      const useGatewayDefault =
        !input.model && gateway && (!saved || gateway.routes.has(saved.instanceId));
      const current =
        useGatewayDefault || (input.model && input.model.instanceId !== builtInClaude)
          ? yield* readCatalog()
          : undefined;
      const modelSelection =
        input.model ??
        (useGatewayDefault && current ? selectDefault(current.models, saved) : saved);
      if (!modelSelection)
        return refuse(
          "refused",
          useGatewayDefault && current
            ? current.reading
              ? "The gateway has no available model for the applied credential."
              : "The gateway did not answer the model-list request."
            : "Choose a model in the composer before starting a session.",
        );
      if (modelSelection.instanceId === builtInClaude)
        return refuse(
          "refused",
          "The default Claude instance has been retired. Choose Claude in the model picker.",
        );
      if (input.model && current) {
        const problem = checkModel(
          current,
          input.model,
          "This model or its options are no longer offered",
        );
        if (problem) return refuse("refused", problem);
      }
      const threadId = initialThread;
      const initialMessage = yield* wireJson(message);
      yield* stageDocuments(threadId, messageId);
      const launched = yield* rpc["orchestration.launchThread"]({
        commandId,
        threadId,
        creationSource: "web",
        projectId: project.id,
        title: input.text.trim().slice(0, 100) || "Pea",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage,
      }).pipe(Effect.timeout("20 seconds"));
      watchBinding(launched.threadId, true);
      return findSent(launched.threadId, new ThreadView(launched.projection));
    }
    if (!input.session || !state) return refuse("missing", "The session does not exist");
    const session = input.session;
    if (state.messages.has(messageId)) return findSent(session, state);
    const run = state.activeRun;
    const delivery = state.delivery;
    const stopping = !!(stop || newerStop || (run && state.stopRequested.has(run.id)));
    const steerable =
      delivery.busy &&
      !delivery.steerBlocked &&
      (!input.attachments.length || state.steering?.activeSteeringAcceptsAttachments !== false);
    const retargeting = changesDocuments(session, state, input.context.targets, documents);
    if (input.mode === "steer" && !stopping && !steerable && !retargeting)
      return refuse("refused", "This run cannot accept a steer");
    const explicitQueue = input.mode === "queue" || retargeting;
    const queue = {
      dispatchMode: { type: "queue_after_active" },
      ...(explicitQueue ? { explicitQueue: true } : {}),
    };
    const payload = { type: "message.dispatch", threadId: session, ...creation, ...message };
    const dispatchTurn = Effect.fnUntraced(function* (command: Schema.Json) {
      const discard = yield* stageDocuments(session, messageId);
      yield* dispatch(command).pipe(
        Effect.tapError((error) =>
          error.refusal === "refused" ? Effect.sync(discard) : Effect.void,
        ),
      );
    });
    if (stopping || explicitQueue || (run && !steerable)) {
      yield* dispatchTurn(yield* wireJson({ ...payload, commandId, ...queue }));
    } else if (steerable) {
      yield* dispatch(
        yield* wireJson({
          ...payload,
          commandId,
          dispatchMode: { type: "steer_active", targetRunId: delivery.run.turn },
          deliveryIntent: input.mode,
        }),
      ).pipe(
        Effect.catchTag(
          "ActUnavailable",
          Effect.fn("T3Engine.queueAfterStop")(function* (error) {
            if (error.refusal !== "refused") return yield* error;
            const pending = stops.get(session);
            if (pending) yield* Deferred.await(pending);
            const current = yield* view(session);
            if (!current.stopRequested.has(delivery.run.turn)) return yield* error;
            const retryId = stableId("send-during-stop", commandId);
            yield* dispatchTurn(yield* wireJson({ ...payload, commandId: retryId, ...queue }));
          }),
        ),
      );
    } else {
      yield* dispatchTurn(
        yield* wireJson({
          ...payload,
          commandId,
          dispatchMode: { type: "start_immediately" },
        }),
      );
    }
    return findSent(session, yield* view(session));
  });

  const editQueued = Effect.fn("T3Engine.editQueued")(function* (
    input: Parameters<AgentHandle["editQueued"]>[0],
  ) {
    if (!input.draftRevision.trim()) return refuse("stale", "A draft revision is required");
    const state = yield* view(input.session);
    if (state.archived) return refuse("closed", "The session is archived");
    const queued = state.queuedMessage(input.id);
    if (!queued) return refuse("missing", "The message has left the queue");
    const targets = contextOf(queued)?.payload.targets;
    const message = yield* prepareMessage(
      { ...input, context: { ...input.context, targets } },
      queued.id,
      state,
    );
    return yield* dispatch(
      yield* wireJson({
        type: "queued-run.edit",
        commandId: stableId("edit-queued", input.session, input.id, input.draftRevision),
        threadId: input.session,
        runId: input.id,
        ...message,
      }),
    ).pipe(
      Effect.as(ok(null)),
      Effect.catchTag(
        "ActUnavailable",
        Effect.fn("T3Engine.recheckEdit")(function* (error) {
          if (error.refusal !== "refused") return yield* error;
          if (!(yield* view(input.session)).queuedMessage(input.id))
            return refuse("missing", "The message has left the queue");
          return yield* error;
        }),
      ),
    );
  });

  const promoteQueued = Effect.fn("T3Engine.promoteQueued")(function* (
    input: Parameters<AgentHandle["promoteQueued"]>[0],
  ) {
    const { session, id, to } = input;
    const state = yield* view(session);
    if (state.archived) return refuse("closed", "The session is archived");
    const message = state.queuedMessage(id);
    if (!message) return refuse("missing", "The message has left the queue");
    const matches = (candidate: ThreadView) => {
      const delivery = candidate.delivery;
      return (
        !stops.has(session) &&
        (to.kind === "start"
          ? !delivery.busy
          : delivery.busy &&
            !delivery.steerBlocked &&
            delivery.run.thread === to.run.thread &&
            delivery.run.turn === to.run.turn)
      );
    };
    if (!matches(state)) return refuse("stale", "The queue destination changed");
    const documents = yield* documentContext;
    if (
      to.kind === "steer" &&
      (!state.promotionReady ||
        changesDocuments(session, state, contextOf(message)?.payload.targets, documents) ||
        (message.attachments.length && state.steering?.activeSteeringAcceptsAttachments === false))
    )
      return refuse("refused", "The current run cannot accept this queued message");
    const payload =
      to.kind === "start"
        ? { type: "queued-run.start", runId: id }
        : { type: "queued-message.promote-to-steer", queuedRunId: id, targetRunId: to.run.turn };
    return yield* dispatch(
      yield* wireJson({ ...payload, threadId: session, commandId: randomUUID() }),
    ).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          if (to.kind === "steer") documents?.discard(session, message.id);
        }),
      ),
      Effect.as(ok(null)),
      Effect.catchTag(
        "ActUnavailable",
        Effect.fn("T3Engine.recheckPromotion")(function* (error) {
          if (error.refusal !== "refused") return yield* error;
          const current = yield* view(session);
          if (!current.queuedMessage(id))
            return refuse("missing", "The message has left the queue");
          if (!matches(current)) return refuse("stale", "The queue destination changed");
          return yield* error;
        }),
      ),
    );
  });

  const cancel = Effect.fn("T3Engine.cancel")(function* (
    input: Parameters<AgentHandle["cancel"]>[0],
  ) {
    if (input.run && input.run.thread !== input.session)
      return refuse("stale", "The run belongs to another session");
    const before = yield* view(input.session);
    const run = before.activeRun;
    if (input.run?.turn !== run?.id) return refuse("stale", "The run is no longer active");
    const targets = run ? [run.id] : before.idleStopTargets;
    if (!targets.length) return refuse("closed", "There is no work to stop");
    const stopped: RunRef[] = targets.map((turn) => ({ thread: input.session, turn }));
    const visited = new Set([input.session]);
    const collect = Effect.fn("T3Engine.collectStopTree")(function* collectStopTree(
      state: ThreadView,
      parentRunId: string,
    ): Effect.fn.Return<boolean, Effect.Error<ReturnType<typeof view>>> {
      for (const child of state.subagents.values()) {
        if (!child.childThreadId || child.runId !== parentRunId || visited.has(child.childThreadId))
          continue;
        const ref = child.childThreadId;
        const childState = yield* view(ref);
        const current = yield* view(input.session);
        if (current.activeRun?.id !== run?.id) return false;
        const childRun = childState.activeRun;
        if (
          !childRun ||
          (child.origin === "app_owned" && !childState.ownsDelegatedRun(child.id, childRun))
        )
          continue;
        visited.add(ref);
        stopped.push({ thread: ref, turn: childRun.id });
        if (!(yield* collect(childState, childRun.id))) return false;
      }
      return true;
    });
    for (const target of targets)
      if (!(yield* collect(before, target)))
        return refuse("stale", "The active run changed while locating its children");
    const current = yield* view(input.session);
    if (
      current.activeRun?.id !== run?.id ||
      (!run && targets.some((target) => !current.idleStopTargets.includes(target)))
    )
      return refuse("stale", "The active run changed before Stop");
    // Close Pe write authority only after all stale checks and before any provider interrupt.
    if (authority) for (const ref of stopped) yield* authority.closePeRunAuthority(ref);
    for (const target of targets)
      yield* dispatch({
        type: "run.interrupt",
        commandId: stableId("stop", input.session, target),
        threadId: input.session,
        runId: target,
        // T3 v0.1.13 couples the queue hold to a deferred child walk that can reach new work.
        // Upstream ask: let a run interrupt hold the queue without scheduling that walk.
        holdQueue: true,
      });
    return ok({ stopped });
  });

  const forkSession = Effect.fn("T3Engine.fork")(function* (
    input: Parameters<AgentHandle["fork"]>[0],
  ) {
    const state = yield* view(input.session);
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

  const act = <A>(effect: Effect.Effect<Outcome<A>, unknown>) =>
    effect.pipe(
      Effect.catch((error) =>
        Effect.succeed(
          error instanceof ActUnavailable
            ? refuse(error.refusal, error.detail)
            : refuse("unavailable", "T3 could not complete the act"),
        ),
      ),
      Effect.catchDefect(() =>
        Effect.succeed(refuse("unavailable", "T3 returned an invalid act response")),
      ),
    );
  const handle: AgentHandle = {
    send: (input) => act(send(input)),
    cancel: (input) =>
      act(
        Effect.suspend(() => {
          if (stops.has(input.session))
            return Effect.succeed(refuse("stale", "Stop is already settling"));
          const done = Deferred.makeUnsafe<void>();
          stops.set(input.session, done);
          return cancel(input).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                stops.delete(input.session);
                Deferred.doneUnsafe(done, Effect.void);
              }),
            ),
          );
        }),
      ),
    fork: (input) => act(forkSession(input)),
    setModel: (input) => act(setModel(input)),
    organize: (input) => act(organize(input)),
    editQueued: (input) => act(editQueued(input)),
    promoteQueued: (input) => act(promoteQueued(input)),
  };
  const assets: AssetPort = {
    stage: (input) => act(stage(input)),
  };
  return {
    handle,
    canRecycle: () =>
      Effect.all([rpc["orchestration.subscribeShell"]({}).pipe(Stream.runHead), readArchive()], {
        concurrency: 2,
      }).pipe(
        Effect.timeout("10 seconds"),
        Effect.map(
          ([shell, archive]) =>
            shell._tag === "Some" &&
            shell.value.kind === "snapshot" &&
            shell.value.resolvedRepositoryIdentityRoots === undefined &&
            [...shell.value.snapshot.threads, ...archive.threads].every(
              (thread) =>
                thread.activeRunId === null &&
                !thread.pendingBackgroundTasks?.length &&
                !thread.pendingRuntimeRequest &&
                !["preparing", "queued", "starting", "running", "waiting"].includes(thread.status),
            ),
        ),
        Effect.orElseSucceed(() => false),
      ),
    assets,
    observeSession,
    observeModels,
    observeCommands,
    gatewayModelReasons,
    settings: rpc.settings,
    providers: providerRuntime(rpc),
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
      view(session).pipe(
        Effect.map((value) => value.snapshot(parentTitleOf(value))),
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

export type SessionEngine = Effect.Success<ReturnType<typeof openEngine>>;
