import { createHash, randomUUID } from "node:crypto";
import { normalize } from "node:path";
import { Effect, FiberSet, Schema, type Scope, Stream } from "effect";
import {
  PeContext,
  QueuedRef,
  SessionRef,
  type AgentHandle,
  type Outcome,
  type RunRef,
  type SessionRow,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import { connectT3 } from "./rpc.ts";
import { BindingProjection, makeBindingFeed } from "./binding-feed.ts";
import type { RunBindingFeed } from "./run-binding.ts";
import { startSidecar } from "./sidecar.ts";
import { sessionRow, ThreadView, type ViewChange } from "./view.ts";
import type * as Wire from "./wire.ts";

export interface EngineOptions {
  readonly baseDir: string;
  readonly workspaceRoot: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly model?: typeof Wire.ModelSelection.Type;
  readonly recordFrame?: (frame: string) => void;
  readonly bindRuns?: (feed: RunBindingFeed) => Effect.Effect<
    {
      closePeRunAuthority(ref: RunRef): void;
    },
    never,
    Scope.Scope
  >;
}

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
  const rpc = yield* connectT3(sidecar, options.recordFrame);
  const observers = yield* FiberSet.make();
  const observe = yield* FiberSet.runtime(observers)();
  const binding = options.bindRuns ? makeBindingFeed() : undefined;
  const authority = binding ? yield* options.bindRuns!(binding.feed) : undefined;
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
    const run = Effect.suspend(() =>
      rpc["orchestration.subscribeThread"]({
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
      ),
    );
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
  const rosterObservers = new Set<Observed<readonly SessionRow[]>>();
  let shellSequence: number | undefined;
  let rosterReady = false;
  const roster = () => [...threads.values()].map(sessionRow);
  const broadcast = () => {
    if (!rosterObservers.size) return;
    const rows = roster();
    for (const emit of rosterObservers) emit(rows);
  };
  const applyShell = (frame: typeof Wire.ShellFrame.Type) => {
    if (frame.kind === "snapshot") {
      threads.clear();
      projects.clear();
      for (const item of [...frame.snapshot.threads, ...frame.snapshot.archivedThreads])
        threads.set(item.id, item);
      for (const project of frame.snapshot.projects) projects.set(project.id, project);
      shellSequence = frame.snapshot.snapshotSequence;
      rosterReady = true;
      broadcast();
    } else if (frame.kind !== "synchronized") {
      // A thread may leave active and enter archive at the same sequence.
      if (shellSequence !== undefined && frame.sequence < shellSequence) return;
      shellSequence = frame.sequence;
      switch (frame.kind) {
        case "thread.updated":
          threads.set(frame.thread.id, frame.thread);
          broadcast();
          break;
        case "thread.removed":
          threads.delete(frame.threadId);
          broadcast();
          break;
        case "project.updated":
          projects.set(frame.project.id, frame.project);
          break;
        case "project.removed":
          projects.delete(frame.projectId);
          break;
      }
    }
  };
  const dispatch = (command: Schema.Json) =>
    rpc["orchestration.dispatchCommand"](command).pipe(
      Effect.timeout("12 seconds"),
      Effect.mapError(commandFailure),
    );
  const requestRefusal = Effect.fn("T3Engine.refuseRequest")(function* (
    session: SessionRef,
    request: Pick<typeof Wire.RuntimeRequest.Type, "kind" | "id">,
  ) {
    if (request.kind === "dynamic_tool_call" || request.kind === "auth_refresh") return;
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
    }).pipe(Effect.ignore);
  });
  const consumeShell = Effect.fn("T3Engine.consumeRoster")(function* (
    frame: typeof Wire.ShellFrame.Type,
  ) {
    applyShell(frame);
    const changed =
      frame.kind === "snapshot"
        ? [...frame.snapshot.threads, ...frame.snapshot.archivedThreads]
        : frame.kind === "thread.updated"
          ? [frame.thread]
          : [];
    for (const thread of changed) {
      watchBinding(
        thread.id,
        thread.activeRunId !== null || !!thread.pendingBackgroundTasks?.length,
      );
      if (thread.pendingRuntimeRequest)
        yield* requestRefusal(thread.id, thread.pendingRuntimeRequest);
    }
  });
  const firstShell = yield* rpc["orchestration.subscribeShell"]({}).pipe(
    Stream.runHead,
    Effect.timeout("10 seconds"),
    Effect.mapError(() => new RosterUnavailable({ reason: "read" })),
  );
  if (firstShell._tag === "None" || firstShell.value.kind !== "snapshot")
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
  const observeSession = (session: SessionRef, emit: Observed<SessionUpdate>) => {
    let current: ThreadView | undefined;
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
              emit({ snapshot: current.snapshot() });
              for (const request of current.requests.values())
                if (request.status === "pending") yield* requestRefusal(session, request);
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
            if (change.kind === "refresh") emit({ snapshot: current.snapshot() });
            if (frame.event.type === "runtime-request.updated")
              for (const request of current.requests.values())
                if (request.status === "pending") yield* requestRefusal(session, request);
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
      fiber.interruptUnsafe();
    };
  };

  const ensureProject = Effect.fn("T3Engine.ensureProject")(function* () {
    for (const project of projects.values())
      if (samePath(project.workspaceRoot, options.workspaceRoot)) return project;
    const id = stableId("Pea workspace", normalize(options.workspaceRoot));
    const project = yield* rpc["projects.mutate"]({
      type: "project.create",
      commandId: id,
      projectId: id,
      title: "Pea",
      workspaceRoot: options.workspaceRoot,
      createWorkspaceRootIfMissing: true,
    }).pipe(Effect.timeout("10 seconds"));
    projects.set(project.id, project);
    return project;
  });

  const send = Effect.fn("T3Engine.send")(function* (input: Parameters<AgentHandle["send"]>[0]) {
    if (!input.draftRevision.trim()) return refuse("stale", "A draft revision is required");
    if (!input.text.trim() && !input.attachments.length)
      return refuse("refused", "The message is empty");
    const commandId = stableId("send", input.session ?? "", input.draftRevision);
    const messageId = stableId("message", commandId);
    const context = Object.keys(input.context).length
      ? yield* wireJson({
          version: 1,
          records: [
            {
              kind: "pea-context",
              version: 1,
              contextId: messageId,
              label: "Pea context",
              payload: yield* Schema.encodeEffect(PeContext)(input.context),
            },
          ],
        })
      : undefined;
    const state = input.session ? yield* view(input.session) : undefined;
    // Asset refs identify already uploaded T3 attachments. Rediscover metadata through the projection.
    const available = new Map(
      [...(state?.messages.values() ?? [])].flatMap((message) =>
        message.attachments.map((attachment) => [attachment.id, attachment] as const),
      ),
    );
    const attachments = input.attachments.map((ref) => available.get(ref));
    if (attachments.some((attachment) => !attachment))
      return refuse("missing", "An attached asset is unavailable");
    const message = {
      messageId,
      text: input.text,
      attachments: yield* wireJson(attachments),
      ...(context ? { context } : {}),
    };
    const findSent = (session: SessionRef, current: ThreadView) => {
      const prior = current.messages.get(messageId);
      if (prior && prior.text !== input.text)
        return refuse("stale", "The draft revision already names a different message");
      const runId = prior?.runId;
      if (!runId) return ok({ session });
      return current.runs.get(runId)?.status === "queued"
        ? ok({ session, queued: QueuedRef.make(runId) })
        : ok({ session, run: { thread: session, turn: runId } });
    };
    if (!input.session || !state) {
      const project = yield* ensureProject();
      const modelSelection = options.model ?? project.defaultModelSelection;
      if (!modelSelection)
        return refuse("refused", "Pick a model in settings before starting a session.");
      const launched = yield* rpc["orchestration.launchThread"]({
        commandId,
        threadId: stableId("session", commandId),
        creationSource: "web",
        projectId: project.id,
        title: input.text.trim().slice(0, 100) || "Pea",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage: message,
      }).pipe(Effect.timeout("20 seconds"));
      watchBinding(launched.threadId, true);
      return findSent(launched.threadId, new ThreadView(launched.projection));
    }
    const session = input.session;
    if (state.archived) return refuse("closed", "The session is archived");
    if (state.messages.has(messageId)) return findSent(session, state);
    const run = state.activeRun;
    const capabilities = state.steering;
    const compactCommand = /^\/compact(?:\s|$)/i.test(
      state.messages.get(run?.userMessageId ?? "")?.text ?? "",
    );
    const canSteer =
      !capabilities ||
      capabilities.supportsActiveSteering ||
      (capabilities.supportsInterrupt && capabilities.supportsSteeringByInterruptRestart);
    const blocked =
      !canSteer ||
      (!!input.attachments.length && capabilities?.activeSteeringAcceptsAttachments === false) ||
      compactCommand ||
      (run && state.stopRequested.has(run.id)) ||
      (run &&
        state.compacting.has(run.id) &&
        capabilities?.activeSteeringDuringCompaction !== true);
    if (input.mode === "steer" && (!run || blocked))
      return refuse("refused", "This run cannot accept a steer");
    const mode =
      input.mode === "queue" || (run && blocked)
        ? {
            dispatchMode: { type: "queue_after_active" },
            ...(input.mode === "queue" ? { explicitQueue: true } : {}),
          }
        : run
          ? {
              dispatchMode: { type: "steer_active", targetRunId: run.id },
              deliveryIntent: input.mode,
            }
          : { dispatchMode: { type: "start_immediately" } };
    yield* dispatch(
      yield* wireJson({
        type: "message.dispatch",
        commandId,
        threadId: session,
        ...creation,
        ...message,
        ...mode,
      }),
    );
    return findSent(session, yield* view(session));
  });

  const cancel = Effect.fn("T3Engine.cancel")(function* (
    input: Parameters<AgentHandle["cancel"]>[0],
  ) {
    if (input.run && input.run.thread !== input.session)
      return refuse("stale", "The run belongs to another session");
    const before = yield* view(input.session);
    const run = before.activeRun;
    if (input.run && input.run.turn !== run?.id)
      return refuse("stale", "The run is no longer active");
    if (!run) return refuse("closed", "There is no active run");
    const stopped: RunRef[] = [{ thread: input.session, turn: run.id }];
    const visited = new Set([input.session]);
    const collect = Effect.fn("T3Engine.collectStopTree")(function* collectStopTree(
      state: ThreadView,
      parentRunId: string,
    ): Effect.fn.Return<boolean, Effect.Error<ReturnType<typeof view>>> {
      for (const child of state.subagents.values()) {
        if (!child.childThreadId || child.runId !== parentRunId || visited.has(child.childThreadId))
          continue;
        const ref = child.childThreadId;
        visited.add(ref);
        const childState = yield* view(ref);
        const current = yield* view(input.session);
        if (current.activeRun?.id !== run.id) return false;
        if (!childState.activeRun) continue;
        stopped.push({ thread: ref, turn: childState.activeRun.id });
        if (!(yield* collect(childState, childState.activeRun.id))) return false;
      }
      return true;
    });
    if (!(yield* collect(before, run.id)))
      return refuse("stale", "The active run changed while locating its children");
    // Close Pe write authority for this exact run tree before any provider interrupt.
    for (const ref of stopped) authority?.closePeRunAuthority(ref);
    const current = yield* view(input.session);
    if (current.activeRun?.id !== run.id)
      return refuse("stale", "The active run changed before Stop");
    const interrupt = (ref: RunRef) =>
      dispatch({
        type: "run.interrupt",
        commandId: stableId("stop", ref.thread, ref.turn),
        threadId: ref.thread,
        runId: ref.turn,
        // At the pin holdQueue also stops thread-wide delegated cohorts. Pe Stop owns these run IDs.
        holdQueue: false,
      });
    const root = stopped[0]!;
    yield* interrupt(root);
    const acknowledged = [root];
    for (const ref of stopped.slice(1)) {
      const child = yield* view(ref.thread);
      if (child.activeRun?.id !== ref.turn) continue;
      yield* interrupt(ref);
      acknowledged.push(ref);
    }
    return ok({ stopped: acknowledged });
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
    cancel: (input) => act(cancel(input)),
    fork: (input) => act(forkSession(input)),
  };
  return {
    handle,
    observeSession,
    settings: rpc.settings,
    pid: sidecar.pid,
    origin: sidecar.origin,
    observeRoster: (emit: Observed<readonly SessionRow[]>) => {
      rosterObservers.add(emit);
      if (rosterReady) emit(roster());
      return () => {
        rosterObservers.delete(emit);
      };
    },
    readSession: (session: SessionRef) =>
      view(session).pipe(Effect.map((value) => value.snapshot())),
  };
});

export type SessionEngine = Effect.Success<ReturnType<typeof openEngine>>;
