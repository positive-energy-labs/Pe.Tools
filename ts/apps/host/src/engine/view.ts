import { DateTime, Effect, Schema } from "effect";
import {
  CallRef,
  ItemRef,
  LaneId,
  isActiveRun,
  MessageRef,
  type Delivery,
  type AssetRef,
  type Item,
  type RunRef,
  type SessionRef,
  type SessionRow,
  type SessionView,
  type SessionLane,
} from "@pe/agent-contracts/pea-session";
import { engineDiagnostics } from "./diagnostic.ts";
import { creditRefusal } from "./lanes.ts";
import * as Wire from "./wire.ts";

type Thread = typeof Wire.Thread.Type;
type ShellThread = typeof Wire.ShellThread.Type;
type Projection = typeof Wire.Projection.Type;
type Run = typeof Wire.Run.Type;
type TurnItem = typeof Wire.TurnItem.Type;
type Message = typeof Wire.Message.Type;

export const phase = (status: Run["status"]) => (status === "preparing" ? "starting" : status);
const active = (status: Run["status"]) => status === "preparing" || isActiveRun(status);
const runRef = (thread: SessionRef, turn: string): RunRef => ({ thread, turn });
export function historicalLane(instanceId: string): SessionLane {
  const id = LaneId.make(instanceId);
  switch (instanceId) {
    case "codex":
      return { kind: "legacy", id, engine: "codex" };
    case "pea-claude":
    case "claudeAgent":
      return { kind: "legacy", id, engine: "claude" };
    default:
      return { kind: "unknown", id };
  }
}
const childKind = (origin: typeof Wire.Subagent.Type.origin) =>
  origin === "app_owned" ? ("delegated" as const) : ("subagent" as const);

// T3 v0.1.13 ThreadSettlementService.isSnoozed. A new request or failure can wake a thread
// before its deadline, without clearing the stored snooze.
const effectiveSnooze = (thread: ShellThread, now: number) => {
  const { snoozedAt, snoozedUntil, pendingRuntimeRequest: request, latestRunCompletedAt } = thread;
  if (!snoozedUntil || DateTime.toEpochMillis(snoozedUntil) <= now) return;
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return;
  if (
    request &&
    (request.kind !== "user_input" ||
      !snoozedAt ||
      DateTime.isGreaterThan(request.createdAt, snoozedAt))
  )
    return;
  const failedAt = latestRunCompletedAt === undefined ? thread.updatedAt : latestRunCompletedAt;
  if (
    (thread.activityRunStatus ?? thread.status) === "failed" &&
    (!snoozedAt || (failedAt && DateTime.isGreaterThan(failedAt, snoozedAt)))
  )
    return;
  return snoozedUntil;
};

// T3's sidebar also wakes a parent when a local side chat or subagent needs the person.
export function sessionRows(
  threads: ReadonlyMap<SessionRef, ShellThread>,
  now: number,
  engineOf: (instanceId: string) => SessionRow["engine"],
) {
  const parentsWithRequests = new Set<SessionRef>();
  for (const child of threads.values()) {
    const request = child.pendingRuntimeRequest;
    let parent = child.lineage.parentThreadId;
    if (!request || !parent || request.kind === "auth_refresh") continue;
    if (child.lineage.sideChat) {
      parentsWithRequests.add(parent);
      continue;
    }
    const live =
      child.activityRunStatus === undefined
        ? child.status !== "idle" && active(child.status)
        : child.activityRunStatus !== null;
    if (
      child.lineage.relationshipToParent !== "subagent" ||
      child.creationSource === "provider" ||
      !live ||
      (request.kind === "user_input" && !request.userOnly)
    )
      continue;
    const seen = new Set([child.id]);
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      parentsWithRequests.add(parent);
      const lineage: ShellThread["lineage"] | undefined = threads.get(parent)?.lineage;
      parent =
        lineage?.relationshipToParent === "subagent" || lineage?.sideChat
          ? lineage.parentThreadId
          : null;
    }
  }
  return Array.from(threads.values(), (thread) =>
    sessionRow(
      thread,
      parentsWithRequests.has(thread.id) ? undefined : effectiveSnooze(thread, now),
      engineOf(thread.modelSelection.instanceId),
    ),
  );
}

const sessionKind = (thread: Thread): SessionRow["kind"] =>
  thread.delegatedFrom ? "delegated" : (thread.lineage.relationshipToParent ?? "thread");

const sessionRow = (
  thread: ShellThread,
  snoozedUntil: DateTime.Utc | undefined,
  engine: SessionRow["engine"],
): SessionRow => {
  const runtime = thread.activityRunStatus ?? thread.status;
  const archiveBlocked =
    runtime === "preparing" ||
    runtime === "starting" ||
    runtime === "running" ||
    (runtime === "queued" && thread.activeRunId !== null);
  return {
    ref: thread.id,
    title: thread.title,
    root: thread.lineage.rootThreadId,
    ...(thread.lineage.parentThreadId ? { parent: thread.lineage.parentThreadId } : {}),
    kind: sessionKind(thread),
    phase: thread.status === "idle" ? "idle" : phase(thread.status),
    updatedAt: thread.updatedAt,
    ...(engine ? { engine } : {}),
    archived: thread.archivedAt !== null,
    pinned: thread.pinnedAt != null,
    shelf: snoozedUntil ? "snoozed" : thread.settledOverride === "settled" ? "settled" : "active",
    ...(snoozedUntil ? { snoozedUntil } : {}),
    autoSettle: thread.autoSettleDisabledAt == null,
    ...(archiveBlocked ? { archiveBlocked: true } : {}),
    ...(thread.titleRegeneration ? { regeneratingTitle: true } : {}),
  };
};

const byId = <T extends { readonly id: string }>(records: readonly T[]) =>
  new Map(records.map((record) => [record.id, record]));

const contextOf = (source: Pick<Message, "context"> | undefined) => {
  for (const candidate of source?.context?.records ?? []) {
    const record = Schema.decodeUnknownOption(Wire.ContextRecord)(candidate);
    if (record._tag === "Some") return record.value;
  }
};

const draftOf = (source: Pick<TurnItem, "text" | "attachments" | "context">) => {
  const stored = source.attachments ?? [];
  const record = contextOf(source);
  const { assetRefs, ...context } = record?.payload ?? {};
  let text = source.text ?? "";
  if (context.viewer) {
    const suffix = `\n\n${Wire.viewerNote(context.viewer)}`;
    if (text.endsWith(suffix)) text = text.slice(0, -suffix.length);
  }
  if (record && context.mentions?.length) {
    const reference = Wire.contextReference(record.contextId);
    if (text === reference) text = "";
    else if (text.endsWith(`\n\n${reference}`)) text = text.slice(0, -reference.length - 2);
  }
  if (context.skill) text = text.replace(/^(\s*)\$/, "$1/");
  return {
    text,
    attachments: assetRefs?.length === stored.length ? assetRefs : stored.map(({ id }) => id),
    context,
  };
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

/**
 * A call's identity: the server that offered it and the tool's own name. Codex reports
 * `server.tool`; Claude reports `mcp__server__tool`; the engine's own kinds (`command_execution`)
 * have no server. Code classifies on both parts, so another server's `diagram` is never Pe's.
 */
export function toolIdentity(wire: string): { server?: string; name: string } {
  const qualified = /^mcp__(.+?)__(.+)$/i.exec(wire) ?? /^([^.]+)\.(.+)$/.exec(wire);
  return qualified ? { server: qualified[1]!, name: qualified[2]! } : { name: wire };
}

/**
 * What a person reads for a tool call: the one mapping from the engine's names to plain words.
 * Add a row to rename a tool on every surface. An unlisted tool reads as its own words, without
 * the server that offered it (no engine or server name reaches a coworker).
 */
const TOOL_LABELS: ReadonlyMap<string, string> = new Map(
  Object.entries({
    pe_find: "Find a capability",
    pe_read: "Read",
    pe_do: "Do",
    pe_feedback: "Report a tooling defect",
    read_image: "Look at an image",
    read_document: "Read a document",
    capture_view: "Capture a view",
    diagram: "Draw a diagram",
    revit_docs_search: "Search the Revit docs",
    revit_docs_fetch: "Read the Revit docs",
    command_execution: "Run a command",
    file_change: "Change files",
    web_search: "Search the web",
    file_search: "Search files",
    subagent: "Hand off to a helper",
    // The engine's own tools Pea was seen calling (0.7.36 field export).
    delegate_task: "Hand off a task",
    orchestrator_capabilities: "Check available helpers",
    t3_thread_read: "Read a chat",
    html_preview: "Preview a page",
    html_render: "Show a page",
    t3_preview_list: "List browser tabs",
    preview_open: "Open a browser tab",
    preview_status: "Check the browser",
    preview_snapshot: "Look at the browser",
    preview_act: "Use the browser",
  }),
);
export function toolLabel(name: string) {
  const words = name
    .split(/[_\s-]+/)
    .filter(Boolean)
    .filter((word, index) => index > 0 || !/^(t3|mcp)$/i.test(word))
    .join(" ")
    .toLowerCase();
  return TOOL_LABELS.get(name) ?? (words ? words[0]!.toUpperCase() + words.slice(1) : "Tool");
}

const providerDiagnostic = (text: string) =>
  /^API Error:/i.test(text.trimStart()) || creditRefusal.test(text.trimStart());

function transcriptItem(item: TurnItem, diagnostics: typeof engineDiagnostics): Item | undefined {
  const ref = ItemRef.make(item.id);
  const run = item.runId ? runRef(item.threadId, item.runId) : undefined;
  const boundRun = run ? { run } : {};
  if (item.type === "user_message")
    return {
      kind: "user",
      ref,
      ...boundRun,
      ...draftOf(item),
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
      text:
        item.type === "error"
          ? "The engine reported a problem."
          : "The engine reported a status change.",
    };
  if (!run) return;
  // A provider's refusal is the engine reporting, not Pea speaking: it is the turn's notice.
  if (item.type === "assistant_message" && providerDiagnostic(item.text ?? ""))
    return { kind: "notice", ref, run, text: "The engine reported a problem." };
  if (item.type === "assistant_message" || item.type === "reasoning")
    return {
      kind: item.type === "reasoning" ? "reasoning" : "assistant",
      ref,
      run,
      text: diagnostics.redact(item.text ?? ""),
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
  const { server, name } = toolIdentity(item.toolName ?? item.type);
  return {
    kind: "tool",
    ref,
    run,
    call: CallRef.make(item.id),
    ...(server ? { server } : {}),
    name,
    label: toolLabel(name),
    // The engine's caption, unless it only restates the tool's name ("pe find").
    title: item.title?.trim().replaceAll(" ", "_") === name ? "" : (item.title ?? ""),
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
  readonly providerTurns: Map<string, typeof Wire.ProviderTurn.Type>;
  readonly requests: Map<string, typeof Wire.RuntimeRequest.Type>;
  readonly itemMessages = new Map<string, string>();
  private readonly providerCreditErrors = new Map<string, string>();
  private readonly failures = new Map<string, NonNullable<TurnItem["failure"]>>();
  private readonly items = new Map<string, { order: number; item: Item }>();
  private readonly local = new Map<string, number>();
  private readonly localOffset: number;

  constructor(
    projection: Projection,
    private readonly diagnostics = engineDiagnostics,
  ) {
    this.thread = projection.thread;
    this.runs = byId(projection.runs);
    this.messages = byId(projection.messages);
    this.subagents = byId(projection.subagents);
    this.providerThreads = byId(projection.providerThreads);
    this.providerTurns = byId(projection.providerTurns);
    this.requests = byId(projection.runtimeRequests);
    for (const item of projection.turnItems) {
      this.rememberFailure(item);
      if (item.messageId) this.itemMessages.set(item.id, item.messageId);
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

  get idleStopTargets() {
    const targets = new Set(
      [...this.subagents.values()].flatMap(({ runId, status }) =>
        runId && (status === "pending" || status === "running" || status === "waiting")
          ? [runId]
          : [],
      ),
    );
    if (this.provider?.pendingBackgroundTasks?.length) {
      const latest = [...this.runs.values()].reduce<Run | undefined>(
        (previous, run) =>
          run.status !== "queued" && (!previous || previous.ordinal < run.ordinal) ? run : previous,
        undefined,
      );
      if (latest) targets.add(latest.id);
    }
    return [...targets];
  }

  get archived() {
    return this.thread.archivedAt !== null;
  }
  get provider() {
    const id = this.thread.activeProviderThreadId;
    return id ? this.providerThreads.get(id) : undefined;
  }
  get delivery(): Delivery {
    const run = this.activeRun;
    return run ? { busy: true, run: runRef(this.thread.id, run.id) } : { busy: false };
  }

  ownsDelegatedRun(taskId: string, run: Run) {
    const source = this.thread.forkedFrom;
    return (
      run.delegatedTaskId === taskId ||
      (run.ordinal === 1 && source?.type === "node" && source.nodeId === taskId)
    );
  }

  attachmentIndex() {
    const byRef = new Map<typeof AssetRef.Type, typeof Wire.Attachment.Type>();
    for (const message of this.messages.values()) {
      const refs = draftOf(message).attachments;
      for (const [index, attachment] of message.attachments.entries()) {
        const ref = refs[index];
        if (ref) byRef.set(ref, attachment);
      }
    }
    return byRef;
  }

  private rememberFailure(item: TurnItem) {
    if (!item.runId) return;
    if (item.type === "error" && item.failure) this.failures.set(item.runId, item.failure);
    const text = item.text?.trim();
    if (item.type === "assistant_message" && text && creditRefusal.test(text)) {
      this.providerCreditErrors.set(item.runId, text.slice(0, 500));
    }
  }

  failureOf(run: string) {
    const failure = this.failures.get(run);
    if (!failure) return;
    // Claude's terminal result may lose the credit error that its assistant frame already carried.
    const credit = this.providerCreditErrors.get(run);
    return {
      raw: failure,
      interpreted:
        failure.message === "Claude gave up after repeated API errors." && credit
          ? { ...failure, code: null, message: credit }
          : failure,
    };
  }

  private putItem(item: TurnItem, order: number): ViewChange {
    const projected = transcriptItem(item, this.diagnostics);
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
        this.rememberFailure(item);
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
        const status = message.runId ? this.runs.get(message.runId)?.status : undefined;
        return status && (status === "queued" || active(status)) ? refresh : unchanged;
      }
      case "subagent.updated": {
        const record = yield* Schema.decodeUnknownEffect(Wire.Subagent)(payload);
        this.subagents.set(record.id, record);
        return refresh;
      }
      case "provider-thread.updated": {
        const record = yield* Schema.decodeUnknownEffect(Wire.ProviderThread)(payload);
        this.providerThreads.set(record.id, record);
        if (record.appThreadId === this.thread.id)
          this.thread = { ...this.thread, activeProviderThreadId: record.id };
        return refresh;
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
      case "provider-session.attached":
      case "provider-session.updated":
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

  get parent() {
    return this.thread.lineage.parentThreadId;
  }

  get modelSelection() {
    return this.thread.modelSelection;
  }

  snapshot(parentTitle?: string, lane?: SessionLane): SessionView {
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
        ...(lineage.parentThreadId
          ? {
              parent: lineage.parentThreadId,
              kind: sessionKind(this.thread),
              ...(parentTitle !== undefined ? { parentTitle } : {}),
            }
          : {}),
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
        lane: lane ?? historicalLane(modelSelection.instanceId),
        model: modelSelection.model,
        ...(modelSelection.options ? { options: modelSelection.options } : {}),
      },
      runs: runs.map((run) => {
        return {
          ref: runRef(ref, run.id),
          phase: phase(run.status),
          ...(run.startedAt ? { startedAt: run.startedAt } : {}),
          // T3 v0.1.13 replaces completedAt with the rewind time when it rolls a run back.
          ...(run.completedAt && run.status !== "rolled_back" ? { endedAt: run.completedAt } : {}),
        };
      }),
      delivery: this.delivery,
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
