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
  type PagePublication,
  type RunRef,
  type SessionRef,
  type SessionRow,
  type SessionView,
  type SessionLane,
} from "@pe/agent-contracts/pea-session";
import { pagePublicationFailureSchema, pagePublishedTextSchema } from "@pe/host-contracts/pe-api";
import { z } from "zod";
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
export function sessionRows(threads: ReadonlyMap<SessionRef, ShellThread>, now: number) {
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
    ),
  );
}

const sessionKind = (thread: Thread): SessionRow["kind"] =>
  thread.delegatedFrom ? "delegated" : (thread.lineage.relationshipToParent ?? "thread");

const sessionRow = (thread: ShellThread, snoozedUntil: DateTime.Utc | undefined): SessionRow => {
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
  const call = {
    ref,
    run,
    call: CallRef.make(item.id),
    name: item.toolName ?? item.type,
    title: item.title ?? item.toolName ?? item.type,
    phase: inProgress(item.status) ? "running" : item.status === "completed" ? "done" : "failed",
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
  } as const;
  // Until the full row is read, a withheld result says nothing yet: no outcome is claimed.
  const page = isPeDo(item)
    ? pageOf(item.outputOmitted ? "running" : call.phase, input, output)
    : undefined;
  return page
    ? {
        kind: "page",
        ...call,
        // The capture is in the product's capture store; its PNG copy in the output is dropped.
        ...(output !== undefined ? { output: withoutImages(output) } : {}),
        ...page,
      }
    : { kind: "tool", ...call };
}

const isPeDo = (item: TurnItem) => /(?:^|[._])pe_do$/.test(item.toolName ?? "");
/**
 * A settled `pe_do` row whose output T3 kept off the stream. Its publication is in that output,
 * and a long Page's arguments arrive cut to one line, so the host reads the full row once.
 */
export const wantsFullRow = (item: TurnItem) =>
  tools.has(item.type) && isPeDo(item) && !inProgress(item.status) && item.outputOmitted === true;

/**
 * Which Page a `pe_do` row publishes and how it ended. The result names the Page (slug and title
 * travel in it, whole); the arguments only say a publish is under way, and only while they fit.
 */
function pageOf(
  phase: "running" | "done" | "failed",
  input: unknown,
  output: unknown,
): { slug: string; pageTitle: string; publication: PagePublication } | undefined {
  const asked = pagePublishInput.safeParse(input);
  const reported = phase === "running" ? undefined : reportedPublication(phase, output);
  if (reported) return reported;
  if (!asked.success) return undefined;
  return {
    slug: asked.data.slug,
    pageTitle: asked.data.title,
    publication: pagePublicationOf(phase, output),
  };
}

/** The Page a `pe_do` call publishes, from its own arguments. */
const pagePublishInput = z.object({ kind: z.literal("page"), slug: z.string(), title: z.string() });

const isImage = (value: unknown) => (value as { type?: unknown } | null)?.type === "image";
/** The output without its image blocks, at any depth: the capture already sits in the store. */
function withoutImages<T>(output: T): T {
  if (Array.isArray(output))
    return output.filter((block) => !isImage(block)).map(withoutImages) as T;
  if (output && typeof output === "object")
    return Object.fromEntries(
      Object.entries(output).map(([key, value]) => [key, withoutImages(value)]),
    ) as T;
  return output;
}

/**
 * The strings a tool output carries, however the engine wrapped it: content blocks, a bare
 * string, `{ content, structuredContent }`, or `{ error, result }`. Image bytes are skipped.
 */
function outputTexts(output: unknown): string[] {
  if (typeof output === "string") return [output];
  if (Array.isArray(output)) return output.flatMap(outputTexts);
  if (!output || typeof output !== "object" || isImage(output)) return [];
  const record = output as Record<string, unknown>;
  return ["error", "text", "content", "result", "structuredContent"].flatMap((key) =>
    outputTexts(record[key]),
  );
}

/** The publication a settled result reports, with the Page it names; none if it reports none. */
function reportedPublication(phase: "done" | "failed", output: unknown) {
  for (const value of outputValues(output)) {
    const published = pagePublishedTextSchema.safeParse(value);
    const failed = pagePublicationFailureSchema.safeParse(value);
    const named = (phase === "done" && published.data) || failed.data;
    if (named)
      return {
        slug: named.slug,
        pageTitle: named.title,
        publication: pagePublicationOf(phase, output),
      };
  }
  return undefined;
}

const outputValues = (output: unknown) =>
  outputTexts(output).flatMap((text) => {
    try {
      return [JSON.parse(text) as unknown];
    } catch {
      return [];
    }
  });

/** How a publication ended, read from its own tool result and never from Pea's reply. */
export function pagePublicationOf(
  phase: "running" | "done" | "failed",
  output: unknown,
): PagePublication {
  if (phase === "running") return { state: "publishing" };
  const texts = outputTexts(output);
  for (const value of outputValues(output)) {
    const published = pagePublishedTextSchema.safeParse(value);
    if (phase === "done" && published.success)
      return {
        state: "published",
        key: published.data.key,
        capture: {
          sha256: published.data.capture.sha256,
          width: published.data.capture.width,
          height: published.data.capture.height,
        },
      };
    const failed = pagePublicationFailureSchema.safeParse(value);
    if (failed.success)
      return { state: "failed", phase: failed.data.phase, reason: failed.data.error };
  }
  return { state: "failed", reason: texts.join("\n").trim() || "The engine gave no reason." };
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
  /** Full rows read with `orchestration.getTurnItem`, by item id; the stream's row withheld them. */
  private readonly fullRows = new Map<string, TurnItem>();
  private readonly wanted = new Set<string>();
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

  /** The ids of rows to read whole, each handed out once. */
  takeWanted() {
    const ids = [...this.wanted];
    this.wanted.clear();
    return ids;
  }

  /** A full row read for one the stream withheld: it replaces that row's projection in place. */
  adoptFullRow(item: TurnItem): ViewChange {
    const at = this.items.get(item.id);
    if (!at) return unchanged;
    this.fullRows.set(item.id, item);
    return this.putItem(item, at.order);
  }

  private putItem(streamed: TurnItem, order: number): ViewChange {
    const full = this.fullRows.get(streamed.id);
    const item = full && full.status === streamed.status ? full : streamed;
    if (item === streamed && wantsFullRow(streamed)) this.wanted.add(streamed.id);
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
