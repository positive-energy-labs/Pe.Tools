import { Effect, Schema } from "effect";
import {
  CallRef,
  ItemRef,
  MessageRef,
  QueuedRef,
  type Item,
  type RunRef,
  type SessionRef,
  type SessionRow,
  type SessionView,
} from "../../../../packages/agent-contracts/src/pea-session.ts";
import * as Wire from "./wire.ts";

type Thread = typeof Wire.Thread.Type;
type Projection = typeof Wire.Projection.Type;
type Run = typeof Wire.Run.Type;
type TurnItem = typeof Wire.TurnItem.Type;
type Message = typeof Wire.Message.Type;

export const phase = (status: Run["status"]) =>
  status === "preparing" ? "starting" : status === "rolled_back" ? "interrupted" : status;
export const active = (status: Run["status"]) =>
  status === "preparing" || status === "starting" || status === "running" || status === "waiting";
const runRef = (thread: SessionRef, turn: string): RunRef => ({ thread, turn });
const childKind = (origin: typeof Wire.Subagent.Type.origin) =>
  origin === "app_owned" ? ("delegated" as const) : ("subagent" as const);

export const sessionRow = (thread: typeof Wire.ShellThread.Type): SessionRow => ({
  ref: thread.id,
  title: thread.title,
  root: thread.lineage.rootThreadId,
  ...(thread.lineage.parentThreadId ? { parent: thread.lineage.parentThreadId } : {}),
  kind: thread.delegatedFrom ? "delegated" : (thread.lineage.relationshipToParent ?? "thread"),
  phase: thread.status === "idle" ? "idle" : phase(thread.status),
  updatedAt: thread.updatedAt,
  archived: thread.archivedAt !== null,
});

const byId = <T extends { readonly id: string }>(records: readonly T[]) =>
  new Map(records.map((record) => [record.id, record]));

const contextOf = (record: Pick<Message, "context">) => {
  for (const candidate of record.context?.records ?? []) {
    const record = Schema.decodeUnknownOption(Wire.ContextRecord)(candidate);
    if (record._tag === "Some") return record.value.payload;
  }
  return {};
};

const inProgress = (status: TurnItem["status"]) =>
  status === "pending" || status === "running" || status === "waiting" || status === "idle";
const tools = new Set([
  "command_execution",
  "dynamic_tool",
  "mcp_tool_call",
  "file_change",
  "web_search",
  "file_search",
  "subagent",
]);

function transcriptItem(item: TurnItem): Item | undefined {
  const ref = ItemRef.make(item.id);
  const run = item.runId ? runRef(item.threadId, item.runId) : undefined;
  const boundRun = run ? { run } : {};
  if (item.type === "user_message")
    return {
      kind: "user",
      ref,
      ...boundRun,
      text: item.text ?? "",
      attachments: (item.attachments ?? []).map(({ id }) => id),
      context: contextOf({ context: item.context ?? { records: [] } }),
    };
  if (
    item.type === "error" ||
    item.type === "system_notice" ||
    item.type.startsWith("run_interrupt_")
  )
    return {
      kind: "notice",
      ref,
      ...boundRun,
      text: item.failure?.message ?? item.message ?? item.title ?? item.type,
    };
  if (!run) return;
  if (item.type === "assistant_message" || item.type === "reasoning")
    return {
      kind: item.type === "reasoning" ? "reasoning" : "assistant",
      ref,
      run,
      text: item.text ?? "",
      streaming: item.streaming ?? inProgress(item.status),
    };
  if (item.type === "proposed_plan" || item.type === "todo_list")
    return {
      kind: "plan",
      ref,
      run,
      steps:
        item.steps?.map(({ text, status }) => ({ text, done: status === "completed" })) ??
        (item.markdown ? [{ text: item.markdown, done: false }] : []),
    };
  if (!tools.has(item.type)) return;
  const input = item.input ?? item.fileName;
  const output = item.output ?? item.diffStr ?? item.result;
  return {
    kind: "tool",
    ref,
    run,
    call: CallRef.make(item.id),
    name: item.toolName ?? item.type,
    title: item.title ?? item.toolName ?? item.type,
    phase: inProgress(item.status) ? "running" : item.status === "completed" ? "done" : "failed",
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
  };
}

export type ViewChange =
  | { kind: "item"; ordinal: number; item: Item }
  | { kind: "refresh" }
  | { kind: "unchanged" };
const unchanged: ViewChange = { kind: "unchanged" };
const refresh: ViewChange = { kind: "refresh" };

/** One projection cache per observed thread. A streamed text replacement touches one map entry. */
export class ThreadView {
  private thread: Thread;
  readonly runs: Map<string, Run>;
  readonly messages: Map<string, Message>;
  readonly subagents: Map<string, typeof Wire.Subagent.Type>;
  readonly providerThreads: Map<string, typeof Wire.ProviderThread.Type>;
  readonly providerSessions: Map<string, typeof Wire.ProviderSession.Type>;
  readonly providerTurns: Map<string, typeof Wire.ProviderTurn.Type>;
  readonly requests: Map<string, typeof Wire.RuntimeRequest.Type>;
  readonly stopRequested = new Set<string>();
  readonly compacting = new Set<string>();
  readonly itemMessages = new Map<string, string>();
  private readonly items = new Map<string, { order: number; item: Item }>();
  private readonly local = new Map<string, number>();
  private readonly localOffset: number;

  constructor(projection: Projection) {
    this.thread = projection.thread;
    this.runs = byId(projection.runs);
    this.messages = byId(projection.messages);
    this.subagents = byId(projection.subagents);
    this.providerThreads = byId(projection.providerThreads);
    this.providerSessions = byId(projection.providerSessions);
    this.providerTurns = byId(projection.providerTurns);
    this.requests = byId(projection.runtimeRequests);
    for (const item of projection.turnItems) {
      if (item.messageId) this.itemMessages.set(item.id, item.messageId);
      if (item.runId && item.type === "run_interrupt_request") this.stopRequested.add(item.runId);
      if (item.runId && item.type === "compaction" && inProgress(item.status))
        this.compacting.add(item.runId);
    }
    this.localOffset =
      projection.visibleTurnItems.find(({ visibility }) => visibility === "local")?.position ??
      projection.visibleTurnItems.length;
    for (const { position, visibility, item } of projection.visibleTurnItems) {
      if (visibility === "local") this.local.set(item.id, position);
      this.putItem(item, position);
    }
  }

  get activeRun() {
    return [...this.runs.values()]
      .filter((run) => active(run.status))
      .reduce<Run | undefined>(
        (latest, run) => (!latest || latest.ordinal < run.ordinal ? run : latest),
        undefined,
      );
  }

  get archived() {
    return this.thread.archivedAt !== null;
  }
  get provider() {
    const id = this.thread.activeProviderThreadId;
    return id ? this.providerThreads.get(id) : undefined;
  }
  get steering() {
    const id =
      this.provider?.providerSessionId ??
      [...this.providerThreads.values()].find(
        (thread) => thread.appThreadId === this.thread.id && thread.providerSessionId !== null,
      )?.providerSessionId;
    const session = id
      ? this.providerSessions.get(id)
      : [...this.providerSessions.values()].findLast(
          (session) => session.status !== "stopped" && session.status !== "error",
        );
    return session?.capabilities.turns;
  }

  private putItem(item: TurnItem, order: number): ViewChange {
    const projected = transcriptItem(item);
    if (!projected) return unchanged;
    this.items.set(item.id, { order, item: projected });
    return { kind: "item", ordinal: order, item: projected };
  }

  apply = Effect.fn("T3ThreadView.apply")(function* (
    this: ThreadView,
    event: Extract<typeof Wire.ThreadFrame.Type, { kind: "event" }>["event"],
  ): Effect.fn.Return<ViewChange | "refetch", Schema.SchemaError> {
    if (event.threadId !== this.thread.id) return "refetch";
    const { type, payload } = event;
    switch (type) {
      case "turn-item.updated": {
        const item = yield* Schema.decodeUnknownEffect(Wire.TurnItem)(payload);
        if (item.type === "run_interrupt_request") return "refetch";
        if (item.messageId) this.itemMessages.set(item.id, item.messageId);
        const run = item.runId ? this.runs.get(item.runId) : undefined;
        if (run?.status === "queued" || run?.status === "rolled_back") return unchanged;
        const order = this.local.get(item.id) ?? this.localOffset + item.ordinal;
        this.local.set(item.id, order);
        return this.putItem(item, order);
      }
      case "run.created":
      case "run.updated": {
        const run = yield* Schema.decodeUnknownEffect(Wire.Run)(payload);
        const before = this.runs.get(run.id);
        if (
          (before?.status === "queued" && run.status !== "queued") ||
          run.status === "rolled_back"
        )
          return "refetch";
        this.runs.set(run.id, run);
        return refresh;
      }
      case "message.updated": {
        const message = yield* Schema.decodeUnknownEffect(Wire.Message)(payload);
        this.messages.set(message.id, message);
        return message.runId && this.runs.get(message.runId)?.status === "queued"
          ? refresh
          : unchanged;
      }
      case "subagent.updated": {
        const record = yield* Schema.decodeUnknownEffect(Wire.Subagent)(payload);
        this.subagents.set(record.id, record);
        return refresh;
      }
      case "provider-thread.updated": {
        const record = yield* Schema.decodeUnknownEffect(Wire.ProviderThread)(payload);
        this.providerThreads.set(record.id, record);
        const queuedPlaceholder =
          record.status === "not_loaded" &&
          record.firstRunOrdinal === null &&
          record.nativeThreadRef === null &&
          record.providerSessionId === null;
        if (record.appThreadId === this.thread.id && !queuedPlaceholder)
          this.thread = { ...this.thread, activeProviderThreadId: record.id };
        return refresh;
      }
      case "provider-session.attached":
      case "provider-session.updated": {
        const record = yield* Schema.decodeUnknownEffect(Wire.ProviderSession)(payload);
        this.providerSessions.set(record.id, record);
        return unchanged;
      }
      case "provider-turn.updated": {
        const record = yield* Schema.decodeUnknownEffect(Wire.ProviderTurn)(payload);
        const tokenUsage = record.tokenUsage ?? this.providerTurns.get(record.id)?.tokenUsage;
        this.providerTurns.set(record.id, { ...record, ...(tokenUsage ? { tokenUsage } : {}) });
        return tokenUsage ? refresh : unchanged;
      }
      case "runtime-request.updated": {
        const request = yield* Schema.decodeUnknownEffect(Wire.RuntimeRequest)(payload);
        this.requests.set(request.id, request);
        return unchanged;
      }
      case "thread.metadata-updated":
      case "thread.provider-switched":
      case "thread.model-selection-updated":
      case "thread.archived":
      case "thread.unarchived":
        this.thread = yield* Schema.decodeUnknownEffect(Wire.Thread)(payload);
        return refresh;
      // These records cannot change a Pe view. Their visible consequences have separate events.
      case "checkpoint-scope.created":
      case "checkpoint.captured":
      case "node.updated":
      case "plan.updated":
      case "thread.visited":
      case "thread.visit-recorded":
      case "thread.tags-updated":
      case "thread.marked-unread":
        return unchanged;
      default:
        return "refetch";
    }
  });

  snapshot(): SessionView {
    const { id: ref, title, lineage, modelSelection, forkedFrom } = this.thread;
    const runs = [...this.runs.values()].sort((left, right) => left.ordinal - right.ordinal);
    const items = [...this.items.values()]
      .sort((left, right) => left.order - right.order)
      .map(({ item }) => item);
    const source =
      forkedFrom?.type === "run"
        ? items.find(
            (item) =>
              item.kind === "user" &&
              item.run?.thread === forkedFrom.threadId &&
              item.run.turn === forkedFrom.runId,
          )
        : undefined;
    const usage =
      this.provider?.contextUsage ??
      [...this.providerTurns.values()].findLast((turn) => turn.tokenUsage)?.tokenUsage;
    return {
      ref,
      title,
      lineage: {
        root: lineage.rootThreadId,
        ...(lineage.parentThreadId ? { parent: lineage.parentThreadId } : {}),
        ...(source?.run
          ? {
              forkedFrom: {
                session: source.run.thread,
                message: MessageRef.make(this.itemMessages.get(source.ref) ?? source.ref),
              },
            }
          : {}),
      },
      model: {
        provider: this.provider?.driver ?? modelSelection.instanceId,
        model: modelSelection.model,
      },
      runs: runs.map((run) => ({
        ref: runRef(ref, run.id),
        phase: phase(run.status),
        ...(run.startedAt ? { startedAt: run.startedAt } : {}),
        ...(run.completedAt ? { endedAt: run.completedAt } : {}),
      })),
      queue: runs
        .filter(({ status }) => status === "queued")
        .sort(
          (left, right) =>
            (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
        )
        .map((run) => ({
          id: QueuedRef.make(run.id),
          text: this.messages.get(run.userMessageId)?.text ?? "",
        })),
      items,
      children: [...this.subagents.values()].flatMap((agent) =>
        agent.childThreadId
          ? [
              {
                ref: agent.childThreadId,
                title: agent.title ?? "Child session",
                phase: agent.status === "pending" ? "queued" : agent.status,
                kind: childKind(agent.origin),
              },
            ]
          : [],
      ),
      background: (this.provider?.pendingBackgroundTasks ?? []).map((task) => ({
        id: task.taskId,
        title: task.description ?? task.command ?? "Background task",
        phase: "running",
      })),
      ...(usage
        ? {
            usage: {
              used: usage.usedTokens,
              ...(usage.maxTokens != null ? { window: usage.maxTokens } : {}),
            },
          }
        : {}),
    };
  }
}
